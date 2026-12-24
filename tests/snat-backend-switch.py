#!/usr/bin/env python3
"""Live nft <-> kmod SNAT backend switch (Linux root, iproute2, nft, Python 3,
psnat.ko loaded and psnat-ctl).

sudo python3 tests/snat-backend-switch.py --ctl /path/to/psnat-ctl

Runs the real jp-ipoe-map-nft apply/teardown (configuration helpers stubbed)
against the real kernel in three temporary namespaces (lan -> router -> wan).
After each switch, a connection opened earlier must keep its mapping, and
new connections must take the configured backend. psnat's "selected"
counter tells the two apart: it counts every new flow the module maps and
none that nft maps. It also shows why Apply must not trust "the kernel policy
exists" alone: while the priority-0 nft table exists, nft still maps every
new connection. With UDP Full Cone, a remote port that nobody contacted must
reach a LAN host and a listed router service through the package's fw4 rules.
"""
import argparse
import json
import os
from pathlib import Path
import re
import selectors
import shutil
import subprocess
import sys
import tempfile
import uuid

ROOT = Path(__file__).resolve().parents[1]
# Wide enough that UDP/TIME_WAIT entries from earlier rounds never exhaust it.
PORTSETS = '40000-40031 41000-41031'
ALLOWED = set(range(40000, 40032)) | set(range(41000, 41032))
PUBLIC = '192.0.2.1'

SERVER = r'''
import selectors, socket
sel = selectors.DefaultSelector()
tcp = socket.socket(); tcp.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
tcp.bind(("198.51.100.1", 9000)); tcp.listen(64); tcp.setblocking(False)
udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); udp.bind(("198.51.100.1", 9001))
udp2 = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); udp2.bind(("198.51.100.1", 9002))
sel.register(tcp, selectors.EVENT_READ, "accept")
sel.register(udp, selectors.EVENT_READ, "udp")
sel.register(udp2, selectors.EVENT_READ, "udp")
print("READY", flush=True)
while True:
    for key, _ in sel.select():
        if key.data == "accept":
            conn, _ = tcp.accept(); conn.setblocking(False)
            sel.register(conn, selectors.EVENT_READ, "tcp")
        elif key.data == "udp":
            _, peer = key.fileobj.recvfrom(64); key.fileobj.sendto(("%s:%d" % peer).encode(), peer)
        else:
            try: data = key.fileobj.recv(64)
            except OSError: data = b""
            if not data:
                sel.unregister(key.fileobj); key.fileobj.close(); continue
            key.fileobj.sendall(("%s:%d" % key.fileobj.getpeername()).encode())
'''

# Long-lived LAN client: keeps "held" TCP connections across backend switches.
CLIENT = r'''
import json, socket, sys
held = {}
def tcp_ask(s):
    s.sendall(b"?"); return s.recv(64).decode()
for line in sys.stdin:
    req = json.loads(line); op = req["op"]
    try:
        if op == "hold":
            s = socket.create_connection(("198.51.100.1", 9000), timeout=3)
            held[req["name"]] = s; out = tcp_ask(s)
        elif op == "ask":
            out = tcp_ask(held[req["name"]])
        elif op == "new_udp":
            out = []
            for _ in range(req["n"]):
                u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); u.settimeout(3)
                u.sendto(b"?", ("198.51.100.1", 9001)); out.append(u.recv(64).decode()); u.close()
        elif op == "udp_eim":
            u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); u.settimeout(3)
            u.bind(("10.0.0.2", 0))
            u.sendto(b"?", ("198.51.100.1", 9001)); r1 = u.recv(64).decode()
            u.sendto(b"?", ("198.51.100.1", 9002)); r2 = u.recv(64).decode()
            u.close()
            out = [r1, r2]
        elif op == "udp_open":
            u = held["udp"] = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); u.settimeout(3)
            u.sendto(b"?", ("198.51.100.1", 9001)); out = u.recv(64).decode()
        elif op == "udp_recv":
            held["udp"].settimeout(req["timeout"])
            try: out = held["udp"].recv(64).decode()
            except socket.timeout: out = ""
        elif op == "new_tcp":
            out = []
            for _ in range(req["n"]):
                s = socket.create_connection(("198.51.100.1", 9000), timeout=3)
                out.append(tcp_ask(s)); s.close()
        print(json.dumps({"ok": True, "out": out}), flush=True)
    except OSError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}), flush=True)
'''

MOCKS = r'''
append() { local old; eval "old=\"\${$1-}\""; eval "$1=\"\$old\${old:+\${3:- }}\$2\""; }
list_contains() { local value; eval "value=\"\${$1-}\""; case " $value " in *" $2 "*) return 0;; *) return 1;; esac; }
jp_forward_select() { return 0; }
load_reserved_ports() { DONT_SNAT_TO=''; }
jp_ipoe_eif_cgroups() { printf '%s' "${1:+services/$1}"; }
'''

# A sender that the LAN side never contacted: same host, new port.
VISITOR = r'''
import socket, sys
u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); u.bind(("198.51.100.1", 0))
u.sendto(b"visitor", (sys.argv[1], int(sys.argv[2])))
'''

# fw4 in short, with the rules of render_eif_rule in jp-ipoe-setup.
FIREWALL = r'''
table inet eif_fw {
	chain forward {
		type filter hook forward priority filter; policy drop;
		oifname "map-test" accept
		ct state established,related accept
iifname "map-test" ip protocol udp ct direction original ct state new ct status dnat ct label 127 counter accept comment "jp-ipoe UDP Full Cone"
	}
	chain input_wan {
		type filter hook input priority filter; policy drop;
		iifname != "map-test" accept
		ct state established,related accept
iifname "map-test" ip protocol udp ct direction original ct state new ct label 127 counter accept comment "jp-ipoe UDP Full Cone"
	}
}
'''


def check(cond, msg):
    if not cond:
        raise RuntimeError(msg)


def command(*args, input=None, check_rc=True):
    res = subprocess.run(args, input=input, text=True, capture_output=True, timeout=30)
    if check_rc and res.returncode:
        raise RuntimeError('%s failed (%d): %s' % (' '.join(args), res.returncode, res.stderr))
    return res


class Lab:
    def __init__(self, helper, ctl_dir):
        source = re.sub(r'^\. .*$', '', helper.read_text(), flags=re.MULTILINE)
        marker = '\ncase "$1" in'
        check(marker in source, 'helper entry point changed; update test adapter')
        self.functions = source.split(marker)[0] + MOCKS
        self.env = dict(os.environ, PATH=ctl_dir + os.pathsep + os.environ['PATH'])
        prefix = 'jpsw-' + uuid.uuid4().hex[:6]
        self.lan, self.router, self.wan = prefix + '-l', prefix + '-r', prefix + '-w'
        self.owned, self.procs = [], []
        self.service, self.cgroups = prefix, None

    def ns(self, ns, *args, input=None, check_rc=True):
        return command('ip', 'netns', 'exec', ns, *args, input=input, check_rc=check_rc)

    def setup(self):
        for ns in (self.lan, self.router, self.wan):
            command('ip', 'netns', 'add', ns); self.owned.append(ns)
            command('ip', '-n', ns, 'link', 'set', 'lo', 'up')
        command('ip', '-n', self.router, 'link', 'add', 'lan-r', 'type', 'veth',
                'peer', 'name', 'lan0', 'netns', self.lan)
        command('ip', '-n', self.router, 'link', 'add', 'map-test', 'type', 'veth',
                'peer', 'name', 'wan0', 'netns', self.wan)
        for ns, dev, addr in ((self.lan, 'lan0', '10.0.0.2/24'), (self.router, 'lan-r', '10.0.0.1/24'),
                              (self.router, 'map-test', '100.64.0.2/24'),
                              (self.wan, 'wan0', '100.64.0.1/24')):
            command('ip', '-n', ns, 'addr', 'add', addr, 'dev', dev)
            command('ip', '-n', ns, 'link', 'set', dev, 'up')
        command('ip', '-n', self.lan, 'route', 'add', 'default', 'via', '10.0.0.1')
        command('ip', '-n', self.router, 'route', 'add', '198.51.100.0/24', 'via', '100.64.0.1')
        command('ip', '-n', self.wan, 'addr', 'add', '198.51.100.1/32', 'dev', 'lo')
        command('ip', '-n', self.wan, 'route', 'add', '192.0.2.0/24', 'via', '100.64.0.2')
        self.ns(self.router, 'sysctl', '-qw', 'net.ipv4.ip_forward=1')

        server = self.spawn(self.wan, SERVER)
        with selectors.DefaultSelector() as ready:
            ready.register(server.stdout, selectors.EVENT_READ)
            check(ready.select(5) and server.stdout.readline().strip() == 'READY',
                  'wan responder failed to start')
        self.client = self.spawn(self.lan, CLIENT, stdin=subprocess.PIPE)

    def spawn(self, ns, code, stdin=None):
        proc = subprocess.Popen(['ip', 'netns', 'exec', ns, sys.executable, '-u', '-c', code],
                                stdin=stdin, stdout=subprocess.PIPE, text=True)
        self.procs.append(proc)
        return proc

    def spawn_service(self):
        """CLIENT on the router, in the cgroup of a procd service instance."""
        self.cgroups = Path(tempfile.mkdtemp(prefix='jpsw-'))
        command('mount', '-t', 'cgroup2', 'none', str(self.cgroups))
        path = self.cgroups / 'services' / self.service / 'instance1'
        path.mkdir(parents=True)
        proc = self.spawn(self.router, CLIENT, stdin=subprocess.PIPE)
        (path / 'cgroup.procs').write_text(str(proc.pid))
        return proc

    def call(self, proc=None, **req):
        proc = proc or self.client
        proc.stdin.write(json.dumps(req) + '\n'); proc.stdin.flush()
        res = json.loads(proc.stdout.readline())
        check(res['ok'], 'client %s failed: %s' % (req, res.get('error')))
        return res['out']

    def helper(self, action, backend='', eim=False, ecmp=False, eif=False, services='',
               expect_fail=False):
        call = ("apply_rules test map-test %s '%s'" % (PUBLIC, PORTSETS)
                if action == 'apply' else 'teardown_rules test')
        script = (self.functions +
                  '\nJP_IPOE_SNAT_BACKEND=%s\nJP_IPOE_SNAT_EIM=%d\nJP_IPOE_SNAT_ECMP=%d\n'
                  'JP_IPOE_SNAT_EIF=%d\nJP_IPOE_SNAT_EIF_SERVICES=%s\n%s\n' %
                  (backend, eim, ecmp, eif, services, call))
        res = subprocess.run(['ip', 'netns', 'exec', self.router, 'sh', '-s'], input=script,
                             text=True, capture_output=True, timeout=30, env=self.env)
        if expect_fail:
            check(res.returncode != 0, '%s %s unexpectedly succeeded' % (action, backend))
        else:
            check(res.returncode == 0, '%s %s failed: %s' % (action, backend, res.stderr))
        return res

    def ctl(self, *args, check_rc=True):
        return subprocess.run(['ip', 'netns', 'exec', self.router, 'psnat-ctl', *args],
                              text=True, capture_output=True, timeout=30, env=self.env,
                              check=check_rc)

    def selected(self):
        return json.loads(self.ctl('--json', 'stats').stdout)['selected']

    def state(self):
        tables = self.ns(self.router, 'nft', 'list', 'tables', 'inet').stdout.split('\n')
        policies = json.loads(self.ctl('--json', 'get').stdout)
        return ('table inet jpipoe_test' in tables,
                any(p.get('ifname') == 'map-test' for p in policies))

    def new_flows(self):
        """Map 4 UDP + 2 TCP new flows; return how many psnat selected."""
        before = self.selected()
        mapped = self.call(op='new_udp', n=4) + self.call(op='new_tcp', n=2)
        for peer in mapped:
            ip, port = peer.split(':')
            check(ip == PUBLIC and int(port) in ALLOWED, 'unexpected mapping %s' % peer)
        return self.selected() - before

    def visitor_reaches(self, proc=None, expected=True):
        """Open a mapping, then send to it from a remote port it never used."""
        ip, port = self.call(proc, op='udp_open').split(':')
        check(ip == PUBLIC and int(port) in ALLOWED, 'unexpected mapping %s:%s' % (ip, port))
        self.ns(self.wan, sys.executable, '-c', VISITOR, ip, port)
        return self.call(proc, op='udp_recv', timeout=3 if expected else 0.5) == 'visitor'

    def cleanup(self):
        for proc in self.procs:
            proc.kill(); proc.wait()
        if self.cgroups:
            path = self.cgroups / 'services' / self.service
            command('rmdir', str(path / 'instance1'), str(path), check_rc=False)
            command('umount', str(self.cgroups), check_rc=False)
            command('rmdir', str(self.cgroups), check_rc=False)
        for ns in reversed(self.owned):
            command('ip', 'netns', 'delete', ns, check_rc=False)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--helper', type=Path, default=ROOT / 'root/usr/libexec/jp-ipoe-map-nft')
    parser.add_argument('--ctl', default=shutil.which('psnat-ctl'))
    args = parser.parse_args()
    if not args.ctl or command(args.ctl, 'stats', check_rc=False).returncode == 2:
        print('SKIP: psnat module or psnat-ctl is not available')
        return 0
    ctl_dir = os.path.dirname(os.path.abspath(args.ctl))
    check(os.path.basename(args.ctl) == 'psnat-ctl', '--ctl must be named psnat-ctl')

    lab = Lab(args.helper, ctl_dir)
    try:
        lab.setup()
        lab.helper('apply', 'nft')
        check(lab.state() == (True, False), 'nft apply state %s' % (lab.state(),))
        a = lab.call(op='hold', name='a')
        check(lab.new_flows() == 0, 'nft backend: psnat mapped new flows')
        print('PASS: nft backend maps new flows; psnat stays idle')

        lab.helper('apply', 'kmod')
        check(lab.state() == (False, True), 'kmod switch state %s' % (lab.state(),))
        check(lab.call(op='ask', name='a') == a, 'nft-mapped connection changed across switch')
        check(lab.new_flows() == 6, 'kmod backend: new flows not all mapped by psnat')
        b = lab.call(op='hold', name='b')
        print('PASS: nft -> kmod keeps the old connection and maps new flows in the module')

        pol = json.loads(lab.ctl('--json', 'get', '--ifname', 'map-test').stdout)
        check(pol.get('eim_udp') is False, 'expected eim_udp=false, got %r' % (pol,))

        lab.helper('apply', 'kmod', eim=True)
        check(lab.state() == (False, True), 'kmod eim state %s' % (lab.state(),))
        pol = json.loads(lab.ctl('--json', 'get', '--ifname', 'map-test').stdout)
        check(pol.get('eim_udp') is True, 'expected eim_udp=true, got %r' % (pol,))
        check(lab.call(op='ask', name='a') == a, 'nft-mapped connection changed on eim enable')
        check(lab.call(op='ask', name='b') == b, 'kmod-mapped connection changed on eim enable')

        before_hits = json.loads(lab.ctl('--json', 'stats').stdout)['eim_hits']
        peers = lab.call(op='udp_eim')
        check(len(peers) == 2 and peers[0] == peers[1],
              'udp_eim mapped same local port to distinct public peers: %s' % (peers,))
        ip, port = peers[0].split(':')
        check(ip == PUBLIC and int(port) in ALLOWED, 'unexpected eim mapping %s' % peers[0])
        after_hits = json.loads(lab.ctl('--json', 'stats').stdout)['eim_hits']
        check(after_hits > before_hits, 'eim_hits did not increase (%d -> %d)' % (before_hits, after_hits))

        lab.helper('apply', 'kmod', eim=False)
        pol = json.loads(lab.ctl('--json', 'get', '--ifname', 'map-test').stdout)
        check(pol.get('eim_udp') is False, 'expected eim_udp=false after disable, got %r' % (pol,))
        check(json.loads(lab.ctl('--json', 'stats').stdout).get('eim_active') == 0,
              'expected eim_active=0 after EIM disable drain')
        check(lab.call(op='ask', name='a') == a, 'nft-mapped connection changed on eim disable')
        check(lab.call(op='ask', name='b') == b, 'kmod-mapped connection changed on eim disable')
        print('PASS: kmod --eim toggle preserves existing flows and keeps one public UDP port across destinations')

        lab.helper('apply', 'kmod', eim=True, ecmp=True)
        pol = json.loads(lab.ctl('--json', 'get', '--ifname', 'map-test').stdout)
        check(pol.get('eim_udp') is True and pol.get('ecmp') is True,
              'expected eim_udp=true and ecmp=true, got %r' % (pol,))
        check(lab.call(op='ask', name='a') == a, 'nft-mapped connection changed on ecmp enable')
        check(lab.call(op='ask', name='b') == b, 'kmod-mapped connection changed on ecmp enable')
        check(lab.new_flows() == 6, 'kmod --eim --ecmp did not map all new flows')
        lab.helper('apply', 'kmod', eim=False, ecmp=False)
        pol = json.loads(lab.ctl('--json', 'get', '--ifname', 'map-test').stdout)
        check(pol.get('eim_udp') is False and pol.get('ecmp') is False,
              'expected eim_udp=false and ecmp=false after disable, got %r' % (pol,))
        check(json.loads(lab.ctl('--json', 'stats').stdout).get('ecmp_dsts_active') == 0,
              'expected ecmp_dsts_active=0 after ECMP disable drain')
        print('PASS: kmod --ecmp toggle preserves existing flows and drains cleanly on disable')

        # The MAP device owns the public address, as in the protocol handler.
        command('ip', '-n', lab.router, 'addr', 'add', PUBLIC + '/32', 'dev', 'map-test')
        lab.ns(lab.router, 'nft', '-f', '-', input=FIREWALL)
        service = lab.spawn_service()
        lab.helper('apply', 'kmod', eim=True)
        check(not lab.visitor_reaches(expected=False), 'EIM alone let an unknown remote port in')
        lab.helper('apply', 'kmod', eim=True, eif=True)
        pol = json.loads(lab.ctl('--json', 'get', '--ifname', 'map-test').stdout)
        check(pol.get('eif_udp') is True and 'eif_cgroups' not in pol,
              'expected eif_udp=true without services, got %r' % (pol,))
        check(lab.visitor_reaches(), 'Full Cone did not reach the LAN host')
        check(not lab.visitor_reaches(service, expected=False), 'Full Cone opened an unlisted service')
        lab.helper('apply', 'kmod', eim=True, eif=True, ecmp=True, services=lab.service)
        pol = json.loads(lab.ctl('--json', 'get', '--ifname', 'map-test').stdout)
        check(pol.get('eif_cgroups') == ['services/' + lab.service] and pol.get('ecmp') is True,
              'expected eif_cgroups and ecmp, got %r' % (pol,))
        check(lab.visitor_reaches(service), 'Full Cone did not reach the listed router service')
        check(lab.visitor_reaches(), 'listing a service closed Full Cone for the LAN')
        check(lab.call(op='ask', name='a') == a, 'nft-mapped connection changed on eif enable')
        check(lab.call(op='ask', name='b') == b, 'kmod-mapped connection changed on eif enable')
        lab.helper('apply', 'kmod', eim=True)
        check(not lab.visitor_reaches(expected=False), 'disabling EIF left inbound UDP open')
        lab.ns(lab.router, 'nft', 'delete', 'table', 'inet', 'eif_fw')
        print('PASS: kmod --eif opens mappings of LAN hosts and listed router services only')

        lab.helper('apply', 'nft')
        check(lab.state() == (True, False), 'nft switchback state %s' % (lab.state(),))
        check(lab.call(op='ask', name='a') == a, 'nft-mapped connection changed across switchback')
        check(lab.call(op='ask', name='b') == b, 'kmod-mapped connection changed across switchback')
        check(lab.new_flows() == 0, 'nft switchback: psnat still mapped new flows')
        print('PASS: kmod -> nft keeps both old connections and maps new flows in nft')

        # Why Apply must confirm the table is gone: a policy alone takes nothing.
        lab.ctl('set', '--ifname', 'map-test', '--ip', PUBLIC, '--ports', PORTSETS.replace(' ', ','))
        check(lab.state() == (True, True), 'policy beside table state %s' % (lab.state(),))
        check(lab.new_flows() == 0, 'policy beside the nft table mapped new flows')
        print('PASS: with the nft table still present, a listed kernel policy maps no new flow')

        lab.helper('teardown')
        check(lab.state() == (False, False), 'teardown state %s' % (lab.state(),))
        print('PASS: teardown removes both backends')
    finally:
        lab.cleanup()
    return 0


if __name__ == '__main__':
    sys.exit(main())
