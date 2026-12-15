// Short-lived wakeup helper. The caller always rechecks the authoritative
// shell predicate. Report elapsed seconds; helper errors are not timeouts.
'use strict';

const mode = ARGV[0], target = ARGV[1], seconds = int(ARGV[2]);
if (!target || !(seconds > 0))
	exit(1);

const started = clock(true)[0];
const loop = require('uloop');
loop.init();

let listener, check, poll, deadline, bus;
let elapsed = null;

function finish(secondsUsed) {
	elapsed = secondsUsed;
	loop.end();
}

function probe() {
	let ready = check();
	if (ready)
		finish(clock(true)[0] - started);
	else
		poll.set(3000); // Guard against lost notifications and silent errors.
}

if (mode == 'dad') {
	const rtnl = require('rtnl'), c = rtnl.const;
	const addr = arrtoip(iptoarr(target));
	if (!addr)
		exit(1);

	// Only use the multicast event to wake a fresh address dump. A
	// tentative NEWADDR is not DAD success; DADFAILED can coexist with it.
	listener = rtnl.listener(() => poll.set(1),
		[c.RTM_NEWADDR, c.RTM_DELADDR], [c.RTNLGRP_IPV6_IFADDR]);
	check = function() {
		let entries = rtnl.request(c.RTM_GETADDR, c.NLM_F_DUMP | c.NLM_F_REQUEST, { family: c.AF_INET6 });
		if (type(entries) != 'array')
			exit(1);
		for (let entry in entries) {
			if (split(entry.address ?? '', '/')[0] != addr)
				continue;
			if ((entry.flags & c.IFA_F_DADFAILED) || !(entry.flags & c.IFA_F_TENTATIVE))
				return true;
		}
		return false;
	};
}
else if (mode == 'wan6' || mode == 'map') {
	bus = require('ubus').connect(null, 1);
	if (!bus)
		exit(1);
	listener = bus.listener('network.interface', (type, event) => {
		if (event?.interface == target)
			poll.set(1);
	});
	check = function() {
		let status = bus.call('network.interface.' + target, 'status');
		if (!status)
			return false; // netifd may still be creating the interface.
		if (mode == 'map')
			return status.up || !!length(status.errors);
		return !!length(status['ipv6-address']) || !!length(status['ipv6-prefix-assignment']);
	};
}

if (!listener)
	exit(1);

// Subscribe before the first read to close the check/subscribe race.
deadline = loop.timer(seconds * 1000, () => finish(seconds));
poll = loop.timer(1, probe);
loop.run();
loop.done();
if (elapsed == null)
	exit(1);
print(elapsed, '\n');
