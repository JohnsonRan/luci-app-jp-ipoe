'use strict';
'require view';
'require form';
'require fs';
'require rpc';
'require ui';
'require uci';
'require poll';
'require tools.widgets as widgets';

// Read-only subcommands are routed through the wrapper so users without
// write access keep status/preview; mutating commands require the writable
// path and are gated by this.canWrite.
var SETUP_SCRIPT = '/usr/sbin/jp-ipoe-setup';
var READONLY_SCRIPT = '/usr/libexec/jp-ipoe-readonly';
var READONLY_ACTIONS = { status: 1, resolve: 1, apply_status: 1, forward_list: 1 };
// fs.exec is bounded (20s XHR timeout, rpcd SIGKILL at its exec timeout) while
// a full setup can wait minutes for WAN6, so start/repair run detached and
// the UI polls apply_status for the JP_IPOE_APPLY_RC line.
var APPLY_POLL_MS = 2000;
var APPLY_DEADLINE_MS = 5 * 60 * 1000;
var MAPE_CALCULATOR_URL = 'http://ipv4.web.fc2.com/map-e.html';
var TABS = [ 'config', 'status', 'forward' ];

var VIEW_CSS = [
	'.jp-note{margin:.75rem 0;line-height:1.5}',
	'.jp-mono{font-family:monospace;overflow-wrap:anywhere}',
	'.jp-error-text{white-space:pre-line;color:#f44336}',
	'.jp-preview{margin-top:.5rem}',
	'.jp-preview .table{margin:0;max-width:36rem}',
	'.jp-actions{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:.5rem}',
	'.jp-actions .jp-note{flex:1 1 100%;margin:0;text-align:left}',
	'.jp-status-updated{margin-right:auto;opacity:.75}',
	'.jp-forward{max-width:1100px}',
	'.jp-forward .jp-forward-section{margin:1rem 0;padding:1rem;border:1px solid rgba(128,128,128,.3);border-radius:4px}',
	'.jp-forward .jp-forward-summary,.jp-forward .jp-forward-heading{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.75rem}',
	'.jp-forward h3,.jp-forward .jp-forward-summary p{margin:0}',
	'.jp-forward .jp-forward-public{font-size:1.1em}',
	'.jp-forward .jp-forward-note{margin:.75rem 0;line-height:1.5}',
	'.jp-forward details{margin-top:.75rem}',
	'.jp-forward summary{cursor:pointer;padding:.25rem 0}',
	'.jp-forward .jp-forward-ranges{display:grid;grid-template-columns:repeat(auto-fit,minmax(8rem,1fr));gap:.35rem .75rem;max-height:12rem;overflow:auto;list-style:none;padding:.75rem 0;margin:0;font-family:monospace}',
	'.jp-forward .jp-forward-checks{margin:.5rem 0 0 1.25rem;padding:0;line-height:1.5;list-style:disc}',
	'.jp-forward .jp-forward-checks li{margin:.35rem 0}',
	'.jp-forward .jp-forward-fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:1rem;margin:1rem 0}',
	'.jp-forward .jp-forward-selectors{display:grid;grid-template-columns:2fr 1fr;gap:1rem;margin:1rem 0}',
	'.jp-forward .jp-forward-table .td{overflow-wrap:anywhere;white-space:normal}',
	'.jp-forward .jp-forward-field{display:flex;flex-direction:column;gap:.5rem;min-width:0}',
	'.jp-forward .jp-forward-field input,.jp-forward .jp-forward-field select{width:100%;max-width:none;min-width:0;box-sizing:border-box;margin:0}',
	'.jp-forward .jp-forward-actions{display:flex;justify-content:flex-end;gap:.5rem}',
	'.jp-forward .jp-forward-table{overflow-x:auto;margin-top:.75rem}',
	'.jp-forward .jp-forward-table table{min-width:42rem;margin:0}',
	'.jp-forward .jp-forward-empty{text-align:center;padding:1.5rem .5rem;margin:0}',
	'@media(max-width:850px){.jp-forward .jp-forward-fields{grid-template-columns:repeat(2,minmax(0,1fr))}}',
	'@media(max-width:520px){.jp-forward .jp-forward-fields,.jp-forward .jp-forward-selectors{grid-template-columns:minmax(0,1fr)}}'
].join('\n');

// Sequential %s/%d substitution: the subset of LuCI's String.format used
// here, kept local so the view also loads in the Node test harness.
function fmt(text) {
	var args = Array.prototype.slice.call(arguments, 1);
	return String(text).replace(/%[sd]/g, function() {
		return args.length ? String(args.shift()) : '';
	});
}

// Match the backend (jp_forward_port_valid): LuCI's port() accepts 0 and 080.
function validatePortList(section_id, value) {
	var ports = String(value || '').trim().split(/\s+/).filter(Boolean);
	for (var i = 0; i < ports.length; i++)
		if (!/^[1-9][0-9]{0,4}$/.test(ports[i]) || +ports[i] > 65535)
			return _('Enter single ports from 1 to 65535, separated by spaces. Ranges are not supported.');
	return true;
}

// Multi-line text that still wraps inside a notification.
function errorText(text) {
	return E('p', { 'style': 'white-space:pre-line' }, text);
}

var getHostHints = rpc.declare({
	object: 'luci-rpc',
	method: 'getHostHints',
	expect: { '': {} },
	reject: true
});

// Suggestions for the Full Cone services; granted with write access only.
var getServices = rpc.declare({
	object: 'service',
	method: 'list',
	expect: { '': {} }
});

var queryWriteAccess = rpc.declare({
	object: 'session',
	method: 'access',
	params: [ 'scope', 'object', 'function' ],
	expect: { 'access': false }
});

return view.extend({
	load: function() {
		var self = this;
		return Promise.all([
			uci.load('jp_ipoe'),
			// Mirror form.Map's own readonly probe (see LuCI form.js load());
			// session.access is answerable for any valid login session.
			queryWriteAccess('uci', 'jp_ipoe', 'write').then(function(allow) {
				self.canWrite = !!allow;
			}),
			getServices().catch(function() { return {}; }).then(function(services) {
				self.services = services || {};
			})
		]);
	},

	// Lines starting "ERROR:" on stderr are the backend's user-visible failure
	// contract (see CLAUDE.md); every handler that surfaces command failures
	// must extract them through here.
	extractErrorLines: function(text) {
		return (text || '').split(/\n/).filter(function(line) {
			return line.indexOf('ERROR:') === 0;
		});
	},

	// "<title> (exit code N)" followed by the ERROR: lines, or by the last
	// few output lines when the backend printed none.
	formatCommandOutput: function(res, title) {
		var output = (res.stderr || res.stdout || '').trim();
		var errors = this.extractErrorLines(output);
		var lines = errors.length ? errors : output.split(/\n/).filter(function(line) {
			return line && !/^JP_IPOE_/.test(line);
		}).slice(-8);
		return [ fmt(_('%s (exit code %s)'), title || _('Command failed'), res.code) ].concat(lines).join('\n');
	},

	commandError: function(res, title) {
		var error = new Error(this.formatCommandOutput(res, title));
		error.detail = true;
		return error;
	},

	notifyError: function(e) {
		ui.addNotification(null, errorText(e && e.detail
			? e.message : fmt(_('Could not run the setup script: %s'), (e && e.message) || e)), 'error');
	},

	// Route one subcommand through the wrapper or the writable path. The
	// wrapper only accepts the read-only set, so this choice is enforced
	// server-side by the rpcd file ACLs, not just hidden in the UI.
	execSetup: function(args) {
		return fs.exec(READONLY_ACTIONS[args[0]] ? READONLY_SCRIPT : SETUP_SCRIPT, args);
	},

	// Commit exactly one UCI config via the rpcd ubus API (uci.commit takes a
	// config name). Deliberately not uci.apply(): that commits every pending
	// config on the router, not just ours.
	commitJpIpoe: function() {
		return rpc.declare({
			object: 'uci',
			method: 'commit',
			params: [ 'config' ],
			reject: true
		})('jp_ipoe');
	},

	// Guard for every mutating action. Defensive: the rpcd ACL already
	// denies the writable path and the buttons start disabled, so a stale or
	// missed gate shows the refusal instead of silently working.
	requireWrite: function() {
		if (this.canWrite === false) {
			ui.addNotification(null, E('p', _('You do not have permission to change IPoE settings.')), 'error');
			return false;
		}
		return true;
	},

	// LuCI-styled confirmation. The action runs from the confirm button, so a
	// dialog dismissed any other way leaves nothing pending.
	showConfirm: function(title, paragraphs, confirmLabel, confirmClass, action) {
		ui.showModal(title, paragraphs.map(function(text) {
			return E('p', {}, text);
		}).concat([
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Cancel')),
				' ',
				E('button', {
					'class': 'btn cbi-button ' + confirmClass,
					'click': function() {
						ui.hideModal();
						return action();
					}
				}, confirmLabel)
			])
		]));
	},

	formatDuration: function(ms) {
		var seconds = Math.floor(ms / 1000);
		return Math.floor(seconds / 60) + ':' + ('0' + seconds % 60).slice(-2);
	},

	// Latest progress line of the detached run, without the RC/marker lines.
	lastLogLine: function(log) {
		var lines = String(log || '').split(/\n/).map(function(line) {
			return line.trim();
		}).filter(function(line) {
			return line && !/^JP_IPOE_/.test(line);
		});
		return lines.length ? lines[lines.length - 1] : '';
	},

	// Poll the detached run's log until its exit-code line or the deadline. A
	// failed poll (e.g. transient RPC error) is retried, not reported as a
	// setup failure: the backend keeps running regardless.
	pollApply: function(deadline, onProgress) {
		var self = this;
		return this.execSetup(['apply_status']).then(function(res) {
			return res.code === 0 ? (res.stdout || '') : '';
		}, function() { return ''; }).then(function(log) {
			if (onProgress)
				onProgress(log);
			if (/^JP_IPOE_APPLY_RC=\d+$/m.test(log) || Date.now() >= deadline)
				return log;
			return new Promise(function(resolve) { window.setTimeout(resolve, APPLY_POLL_MS); })
				.then(function() { return self.pollApply(deadline, onProgress); });
		});
	},

	// action is 'apply' (start) or 'apply_repair'. Blocks the page with a
	// progress dialog until the detached run reports its exit code, or until
	// the deadline, which is a warning rather than a claimed success.
	runApply: function(action) {
		var self = this, started = Date.now();
		var repair = action === 'apply_repair';
		var elapsed = E('span', {}, '0:00');
		var step = E('span', { 'class': 'jp-mono' }, '-');
		ui.showModal(repair ? _('Reconnecting IPoE') : _('Applying IPoE Settings'), [
			E('p', { 'class': 'spinning' }, _('The setup is running on the router. It can take a few minutes while WAN6 gets an IPv6 address.')),
			E('p', {}, [ _('Elapsed time'), ': ', elapsed ]),
			E('p', {}, [ _('Current step'), ': ', step ]),
			E('p', { 'class': 'jp-note' }, _('Leaving this page does not stop the setup.'))
		]);
		var progress = function(log) {
			var ms = Date.now() - started, line = self.lastLogLine(log);
			if (isFinite(ms))
				elapsed.textContent = self.formatDuration(ms);
			if (line)
				step.textContent = line;
		};
		return this.execSetup([action]).then(function(res) {
			if (res.code !== 0)
				throw self.commandError(res, _('Could not start the setup'));
			return self.pollApply(Date.now() + APPLY_DEADLINE_MS, progress);
		}).then(function(log) {
			var rc = log.match(/^JP_IPOE_APPLY_RC=(\d+)$/m);
			ui.hideModal();
			if (!rc)
				ui.addNotification(null, E('p', fmt(_('No result after %d minutes. The setup may still be running or was interrupted; check the Status tab and the system log.'),
					APPLY_DEADLINE_MS / 60000)), 'warning');
			else if (rc[1] !== '0')
				// jp_ipoe was committed before the run: say so, or a failed run
				// reads as if the old settings were still saved.
				ui.addNotification(null, errorText(self.formatCommandOutput({ code: rc[1], stderr: log },
					repair ? _('Reconnect failed') : _('Setup failed')) + '\n\n' +
					_('The settings are saved but not fully in effect. The Status tab shows what is running now.')), 'error');
			else if (/^JP_IPOE_UNCHANGED=1$/m.test(log))
				ui.addTimeLimitedNotification(null, E('p', _('Nothing changed and MAP-E is up, so nothing was restarted. If traffic still fails, use Force Reconnect.')), 10000, 'info');
			else
				ui.addTimeLimitedNotification(null, E('p', _('Setup finished and MAP-E is up.')), 5000, 'info');
		}).catch(function(e) {
			ui.hideModal();
			self.notifyError(e);
		});
	},

	// One Apply/Reconnect/Stop at a time: a second action would replace or
	// close the first one's dialog while its save or RPC is still pending.
	actionInProgress: function() {
		if (!this.actionBusy)
			return false;
		ui.addTimeLimitedNotification(null, E('p', _('Another IPoE action is still running. Please wait.')), 5000, 'info');
		return true;
	},

	runExclusive: function(fn) {
		var self = this;
		if (this.actionInProgress())
			return Promise.resolve();
		this.actionBusy = true;
		return Promise.resolve().then(fn).then(function(value) {
			self.actionBusy = false;
			return value;
		}, function(e) {
			self.actionBusy = false;
			throw e;
		});
	},

	applyIPoE: function(map, force) {
		var self = this;
		if (!this.requireWrite())
			return;
		return this.runExclusive(function() {
			return self.saveAndApply(map, force);
		});
	},

	saveAndApply: function(map, force) {
		var self = this;
		// Save stages session deltas. Only commit jp_ipoe, then let the CLI read it.
		return map.save(null, true).catch(function(e) {
			ui.addNotification(null, E('p', _('Could not save the settings; nothing was applied.') + ' ' + (e.message || e)), 'error');
			throw e;
		}).then(function() {
			return self.commitJpIpoe().catch(function(e) {
				ui.addNotification(null, E('p', _('Could not commit the jp_ipoe configuration; nothing was applied.') + ' ' + (e.message || e)), 'error');
				throw e;
			});
		}).then(function() {
			return self.runApply(force ? 'apply_repair' : 'apply');
		}).catch(function() { /* surfaced above */ });
	},

	confirmReconnect: function(map) {
		var self = this;
		if (!this.requireWrite() || this.actionInProgress())
			return;
		this.showConfirm(_('Force Reconnect'), [
			_('This saves the settings and reruns the full setup, even if nothing changed. Use it when MAP-E looks connected but traffic fails.'),
			_('IPv4 and IPv6 traffic can be interrupted until the setup finishes, which can take a few minutes.')
		], _('Force Reconnect'), 'cbi-button-negative', function() {
			return self.applyIPoE(map, true);
		});
	},

	confirmStop: function() {
		var self = this;
		if (!this.requireWrite() || this.actionInProgress())
			return;
		this.showConfirm(_('Stop IPoE'), [
			_('Stop MAP-E now? IPv4 traffic over IPoE will be interrupted.'),
			_('WAN6 and IPv6 port forwarding rules are kept. If Enable at Boot is on, IPoE starts again at the next boot.')
		], _('Stop IPoE'), 'cbi-button-negative', function() {
			return self.stopIPoE();
		});
	},

	stopIPoE: function() {
		var self = this;
		return this.runExclusive(function() {
			ui.showModal(_('Stopping IPoE'), [
				E('p', { 'class': 'spinning' }, _('Stopping MAP-E...'))
			]);
			return self.runStop();
		});
	},

	runStop: function() {
		var self = this;
		return this.execSetup(['stop']).then(function(res) {
			ui.hideModal();
			if (res.code === 0)
				ui.addTimeLimitedNotification(null, E('p', _('MAP-E stopped.')), 5000, 'info');
			else
				self.notifyError(self.commandError(res, _('Could not stop IPoE')));
		}).catch(function(e) {
			ui.hideModal();
			self.notifyError(e);
		});
	},

	// mapcalc PORTSETS ("lo-hi ...") -> { ranges, ports }, or null if malformed.
	parsePortRanges: function(text) {
		var tokens = String(text).trim().split(/\s+/).filter(Boolean), ports = 0;
		for (var i = 0; i < tokens.length; i++) {
			var m = tokens[i].match(/^(\d+)(?:-(\d+))?$/);
			var first = m && Number(m[1]), last = m && Number(m[2] || m[1]);
			if (!m || first < 1 || last > 65535 || first > last)
				return null;
			ports += last - first + 1;
		}
		return { ranges: tokens.length, ports: ports };
	},

	portRangeSummary: function(text) {
		if (text == null || text === '-' || text === _('Unavailable') || !String(text).trim())
			return _('Unavailable');
		var r = this.parsePortRanges(text);
		return r ? fmt(_('Ranges: %d · Assigned ports: %d'), r.ranges, r.ports) : _('Unknown');
	},

	// Single source for the status tables: renderStatusPanel builds the rows
	// per group from id/label, updateStatus fills them via get(data).
	statusFields: function() {
		var self = this;
		var num = function(obj, key) {
			var value = (obj || {})[key];
			return (typeof value === 'string' || typeof value === 'number') && /^[0-9]+$/.test(value)
				? Number(value) : null;
		};
		var counter = function(data, key) {
			var value = num(data.conntrack, key);
			return value === null ? _('Unavailable') : String(value);
		};
		var snatCounter = function(data, key) {
			var value = num(data.psnat, key);
			return { text: value === null ? _('Unavailable') : String(value) };
		};
		return [
			{ id: 's-mape-state', group: 'connection', label: _('MAP-E Tunnel'), get: function(d) {
				var up = d.mape_state === 'up';
				return { text: up ? _('Connected') : _('Disconnected'), ok: up, bold: true };
			} },
			{ id: 's-mape-ipv4', group: 'connection', label: _('Public IPv4 Address'), get: function(d) { return { text: d.mape_ipv4 || _('Not assigned'), ok: !!d.mape_ipv4 }; } },
			{ id: 's-port-info', group: 'connection', label: _('Assigned Port Ranges'), get: function(d) { return { text: d.port_info || '-' }; } },
			{ id: 's-wan6-ipv6', group: 'connection', label: _('WAN6 IPv6 Address'), get: function(d) { return { text: d.wan6_ipv6 || _('No IPv6 address'), ok: !!d.wan6_ipv6 }; } },
			{ id: 's-br-addr', group: 'connection', label: _('BR Address'), get: function(d) { return { text: d.br_addr || _('Not set'), ok: !!d.br_addr }; } },
			{ id: 's-wan6-iface', group: 'connection', label: _('WAN6 Interface'), get: function(d) {
				var device = d.wan6_device && d.wan6_device !== 'unknown' ? ' (' + d.wan6_device + ')' : '';
				return { text: d.wan6_iface ? d.wan6_iface + device : '-' };
			} },
			{ id: 's-mape-iface', group: 'connection', label: _('MAP-E Interface'), get: function(d) {
				return { text: d.mape_iface ? d.mape_iface + ' (map-' + d.mape_iface + ')' : '-' };
			} },
			{ id: 's-snat-backend', group: 'connection', label: _('SNAT Backend'), get: function(d) {
				if (d.snat_backend === 'kmod')
					return { text: _('Kernel module'), ok: true };
				if (d.snat_backend === 'nft')
					return { text: 'nftables', ok: true };
				return { text: '-' };
			} },
			// Kernel module counters (section shown only for the kmod backend).
			{ id: 's-snat-ports', group: 'snat', label: _('Usable Ports'), get: function(d) {
				var ports = num(d.psnat, 'ports');
				if (ports === null)
					return { text: _('Unavailable') };
				var assigned = d.port_info ? self.parsePortRanges(d.port_info) : null;
				var reserved = assigned ? assigned.ports - ports : 0;
				return { text: reserved > 0 ? fmt(_('%d (%d reserved for port forwarding)'), ports, reserved) : String(ports) };
			} },
			{ id: 's-snat-udp-nat', group: 'snat', label: _('UDP NAT Type'), get: function(d) {
				var snat = d.psnat || {};
				if (snat.eim_udp === '0')
					return { text: _('Off') };
				if (snat.eim_udp !== '1')
					return { text: _('Unavailable') };
				var type = snat.eif_udp === '1' ? _('Full Cone (EIM + EIF)') : 'EIM';
				var active = num(snat, 'eim_active'), hits = num(snat, 'eim_hits'), misses = num(snat, 'eim_misses'), conflicts = num(snat, 'eim_conflicts');
				return active !== null && hits !== null && misses !== null && conflicts !== null
					? { text: fmt(_('%s (active: %d, hits: %d, misses: %d, conflicts: %d)'), type, active, hits, misses, conflicts), ok: true }
					: { text: type, ok: true };
			} },
			{ id: 's-snat-eif-services', group: 'snat', label: _('Full Cone for Proxy Services'), get: function(d) {
				var services = (d.psnat || {}).eif_services;
				return { text: services ? services.split(' ').join(', ') : '-' };
			} },
			{ id: 's-snat-ecmp', group: 'snat', label: _('ECMP Optimization'), get: function(d) {
				var ecmp = (d.psnat || {}).ecmp;
				if (ecmp === '1') {
					var dsts = num(d.psnat, 'ecmp_dsts_active'), hits = num(d.psnat, 'ecmp_hits'), explores = num(d.psnat, 'ecmp_explores'), samples = num(d.psnat, 'ecmp_samples');
					return dsts !== null && hits !== null && explores !== null && samples !== null
						? { text: fmt(_('Enabled (targets: %d, hits: %d, explores: %d, samples: %d)'), dsts, hits, explores, samples), ok: true }
						: { text: _('Enabled'), ok: true };
				}
				if (ecmp === '0')
					return { text: _('Disabled') };
				return { text: _('Unavailable') };
			} },
			{ id: 's-snat-selected', group: 'snat', label: _('Mapped Connections'), get: function(d) { return snatCounter(d, 'selected'); } },
			{ id: 's-snat-extended', group: 'snat', label: _('Extended Searches'), get: function(d) { return snatCounter(d, 'extended'); } },
			{ id: 's-snat-failed', group: 'snat', label: _('Failed Allocations'), get: function(d) {
				var exhausted = num(d.psnat, 'exhausted'), miss = num(d.psnat, 'budget_miss'), nat = num(d.psnat, 'nat_fail');
				if (exhausted === null || miss === null)
					return { text: _('Unavailable') };
				nat = nat || 0;
				var total = exhausted + miss + nat;
				return total > 0
					? { text: fmt(_('%d (no free port: %d, search limit: %d, NAT error: %d)'), total, exhausted, miss, nat), ok: false }
					: { text: '0' };
			} },
			{ id: 's-pppoe-metric', group: 'connection', label: _('PPPoE Fallback Metric'), get: function(d) { return { text: d.pppoe_fallback_metrics || _('None') }; } },
			{ id: 's-ct-count', group: 'conntrack', label: _('Entries / Limit'), get: function(d) { return { text: counter(d, 'count') + ' / ' + counter(d, 'max') }; } },
			{ id: 's-ct-insert-failed', group: 'conntrack', label: _('Insert Failures'), get: function(d) { return { text: counter(d, 'insert_failed') }; } },
			{ id: 's-ct-drop', group: 'conntrack', label: _('Drops'), get: function(d) { return { text: counter(d, 'drop') }; } },
			{ id: 's-ct-early-drop', group: 'conntrack', label: _('Early Evictions'), get: function(d) { return { text: counter(d, 'early_drop') }; } }
		];
	},

	render: function() {
		var self = this;

		var m, s, o;

		m = new form.Map('jp_ipoe', null, _('Set up NTT IPoE MAP-E, such as OCN Virtual Connect and v6plus, on a DHCPv6 WAN. Applying changes WAN6, LAN IPv6 and firewall settings and can briefly interrupt IPv4 and IPv6.'));

		s = m.section(form.NamedSection, 'config', 'jp_ipoe', _('Basic Settings'));
		s.addremove = false;

		o = s.option(form.Flag, 'enabled', _('Enable at Boot'), _('Run the setup automatically when the router starts.'));
		o.default = o.disabled;

		o = s.option(widgets.DeviceSelect, 'wan_device', _('WAN Device'), _('Physical port connected to the ONU or home gateway, for example eth0. Its MAC address forms the DHCPv6 client ID of WAN6.'));
		o.default = 'eth0';
		o.noaliases = true;

		o = s.option(widgets.NetworkSelect, 'wan6_iface', _('WAN6 Interface'), _('Choose an existing DHCPv6 interface, or enter a new name to create it on Apply. An interface that uses another protocol is never converted.'));
		o.default = 'wan6';
		o.nocreate = false;

		o = s.option(form.Value, 'mape_iface', _('MAP-E Interface'), _('Name of the tunnel interface that this page creates and manages. Keep the default unless the name is already in use.'));
		o.default = 'wan6mape';
		o.placeholder = 'wan6mape';
		// Mirror validate_interface_roles/validate_config: the kernel device is
		// "map-<name>" and Linux allows 15 characters.
		o.validate = function(section_id, value) {
			if (!value)
				return true;
			if (!/^[A-Za-z0-9_]{1,11}$/.test(value))
				return _('Use up to 11 letters, digits or underscores.');
			if (value === 'lan' || value === this.section.formvalue(section_id, 'wan6_iface'))
				return _('Use a name that differs from the LAN and WAN6 interfaces.');
			return true;
		};

		o = s.option(form.Flag, 'dhcpv6_relay', _('LAN IPv6 Relay'), _('Relay RA, DHCPv6 and NDP from WAN6 to LAN. Turn on when the line provides only a /64 without prefix delegation (PD). Turn off when a prefix such as a /56 is delegated, to use normal server mode.'));
		o.default = o.enabled;
		o.rmempty = false;

		s = m.section(form.NamedSection, 'config', 'jp_ipoe', _('MAP-E Parameters'));
		s.addremove = false;

		o = s.option(form.Flag, 'legacymap', _('Use Legacy MAP'), _('Use the draft (pre-RFC 7597) interface identifier. Required for OCN Virtual Connect and v6plus.'));
		o.default = o.enabled;
		o.rmempty = false;

		o = s.option(form.Flag, 'auto', _('Auto Parameters'), _('Look up the MAP rule for the WAN6 prefix in the built-in OCN Virtual Connect and v6plus list. Turn off to enter the parameters manually.'));
		o.default = o.disabled;
		o.rmempty = false;

		o = s.option(form.DummyValue, '_preview', _('Parameter Preview'), _('Look up the parameters for the current WAN6 prefix without changing anything. WAN6 needs a global IPv6 address.'));
		o.renderWidget = function() {
			return E('div', {}, [
				E('button', {
					'class': 'btn cbi-button cbi-button-neutral',
					'click': ui.createHandlerFn(self, 'previewParams')
				}, _('Preview Parameters')),
				E('div', { 'id': 'jp-preview-out', 'class': 'jp-preview', 'aria-live': 'polite' })
			]);
		};

		// Manual mode: BR, ipaddr and ip6prefix are required (validate_config
		// rejects them too); the numeric fields fall back to the OCN defaults.
		o = s.option(form.Value, 'br_addr', _('BR Address'), fmt(_('IPv6 address of the border relay (BR), from your provider or the <a href="%s" target="_blank" rel="noreferrer">MAP-E calculator</a>.'), MAPE_CALCULATOR_URL));
		o.datatype = 'ip6addr';
		o.rmempty = false;
		o.placeholder = '2001:f88:...';
		o.depends('auto', '0');

		o = s.option(form.Value, 'ipaddr', _('IPv4 Prefix'), _('IPv4 prefix of the MAP rule, from your provider or the MAP-E calculator.'));
		o.datatype = 'ip4addr';
		o.rmempty = false;
		o.depends('auto', '0');

		o = s.option(form.Value, 'ip4prefixlen', _('IPv4 Prefix Length'), _('Normally 20 for OCN.'));
		o.datatype = 'integer';
		o.default = '20';
		o.optional = true;
		o.depends('auto', '0');

		o = s.option(form.Value, 'ip6prefix', _('IPv6 Prefix'), _('IPv6 prefix of the MAP rule (e.g. 2400:4050::).'));
		o.datatype = 'ip6addr';
		o.rmempty = false;
		o.depends('auto', '0');

		o = s.option(form.Value, 'ip6prefixlen', _('IPv6 Prefix Length'), _('Normally 38 for OCN.'));
		o.datatype = 'integer';
		o.default = '38';
		o.optional = true;
		o.depends('auto', '0');

		o = s.option(form.Value, 'ealen', _('EA-bits Length'), _('Normally 18 for OCN.'));
		o.datatype = 'integer';
		o.default = '18';
		o.optional = true;
		o.depends('auto', '0');

		o = s.option(form.Value, 'psidlen', _('PSID Length'), _('Normally 6 for OCN.'));
		o.datatype = 'integer';
		o.default = '6';
		o.optional = true;
		o.depends('auto', '0');

		o = s.option(form.Value, 'offset', _('PSID Offset'), _('Normally 6 for OCN.'));
		o.datatype = 'integer';
		o.default = '6';
		o.optional = true;
		o.depends('auto', '0');

		s = m.section(form.NamedSection, 'config', 'jp_ipoe', _('Advanced Settings'));
		s.addremove = false;

		o = s.option(form.ListValue, 'snat_backend', _('SNAT Backend'), _('How outbound IPv4 connections share the assigned ports. nftables (default) rotates through the port ranges, so a new connection can fail when its range is full. The kernel module searches all ranges for a free port and needs kmod-psnat and psnat-ctl. Switching takes effect on Apply without restarting MAP-E.'));
		o.value('nft', 'nftables');
		o.value('kmod', _('Kernel module'));
		o.default = 'nft';
		o.rmempty = false;

		// One choice for snat_eim and snat_eif, since EIF needs EIM.
		o = s.option(form.ListValue, '_udp_nat', _('UDP NAT Type'), _('EIM reuses the same public port when a LAN host sends UDP from one local port to multiple destinations (Port-Restricted Cone NAT). Full Cone also lets any remote host reach that LAN port while the mapping is active, which can help P2P games and voice chat. UDP that leaves through PPPoE is not covered. Takes effect on Apply without restarting MAP-E.'));
		o.value('off', _('Off'));
		o.value('eim', 'EIM');
		o.value('eif', _('Full Cone (EIM + EIF)'));
		o.depends('snat_backend', 'kmod');
		o.default = 'off';
		o.rmempty = false;
		o.load = function(section_id) {
			var on = function(option) {
				return /^(1|on|true|yes|enabled)$/.test(uci.get('jp_ipoe', section_id, option) || '');
			};
			return !on('snat_eim') ? 'off' : (on('snat_eif') ? 'eif' : 'eim');
		};
		o.write = function(section_id, value) {
			uci.set('jp_ipoe', section_id, 'snat_eim', value === 'off' ? '0' : '1');
			uci.set('jp_ipoe', section_id, 'snat_eif', value === 'eif' ? '1' : '0');
		};
		o.remove = function(section_id) {
			uci.unset('jp_ipoe', section_id, 'snat_eim');
			uci.unset('jp_ipoe', section_id, 'snat_eif');
		};

		o = s.option(form.DynamicList, 'snat_eif_service', _('Full Cone for Proxy Services'), _('Services on this router that send UDP for LAN hosts, such as a transparent proxy. Pick a running service or enter its name. Full Cone then also covers the UDP it sends directly; traffic through a proxy node keeps the NAT type of that node. Any remote host can reach the open UDP ports of these services. Plain DNS queries are left out.'));
		Object.keys(self.services).sort().forEach(function(name) {
			if (Object.keys(self.services[name].instances || {}).length)
				o.value(name);
		});
		o.depends('_udp_nat', 'eif');
		o.optional = true;
		o.retain = true;
		o.validate = function(section_id, value) {
			return !value || /^[A-Za-z0-9_.-]+$/.test(value) ||
				_('Use only letters, digits, dots, hyphens and underscores.');
		};

		o = s.option(form.Flag, 'snat_ecmp', _('ECMP Optimization'), _('Passively time TCP handshakes and initial UDP replies (such as QUIC/HTTP3 and WireGuard) to high-latency destinations (>= 50 ms) and prefer faster MAP-E public ports per protocol using a 30-minute sliding window with adaptive exploit-explore selection (80% exploit when warmed). Adds zero extra probe traffic and works with software flow offloading and every UDP NAT type. Takes effect on Apply without restarting MAP-E.'));
		o.depends('snat_backend', 'kmod');
		o.default = o.disabled;
		o.rmempty = false;

		o = s.option(form.Value, 'dont_snat_to', _('Reserved IPv4 Ports'), _('Space-separated single ports that outbound NAT must not use, for example for a manual inbound rule. This does not open them, and Port Forwarding reserves its own ports. Takes effect on Apply without restarting MAP-E.'));
		o.validate = validatePortList;
		o.optional = true;
		o.placeholder = '2938 7088 10233';

		o = s.option(form.Flag, 'udp_via_pppoe', _('Route UDP via PPPoE'), _('Send new LAN IPv4 UDP flows, such as games and voice calls, through the PPPoE interface in the WAN zone. Helps when MAP-E is congested. Needs exactly one PPPoE interface in the WAN zone; while it is down, UDP uses MAP-E. Changing this restarts WAN6 and MAP-E on Apply.'));
		o.default = o.disabled;
		o.rmempty = false;

		o = s.option(form.Value, 'udp_pppoe_exclude_ports', _('UDP Ports Kept on MAP-E'), _('Space-separated destination UDP ports that stay on MAP-E. The default keeps DNS (53), NTP (123) and QUIC (443) on MAP-E, so web and video traffic keeps IPoE bandwidth. Changing this restarts WAN6 and MAP-E on Apply.'));
		o.default = '53 123 443';
		o.placeholder = '53 123 443';
		o.rmempty = false;
		o.validate = validatePortList;
		o.depends('udp_via_pppoe', '1');

		o = s.option(form.Flag, 'other_via_pppoe', _('Route Other Protocols via PPPoE'), _('Send new LAN IPv4 traffic other than TCP, UDP and ICMP (such as GRE and ESP) via PPPoE. To keep PPTP and IPsec on the same public IP, this includes TCP 1723 and UDP 500/4500 even if excluded above. Requires exactly one WAN-zone PPPoE interface. Applying this change restarts WAN6 and MAP-E.'));
		o.default = o.disabled;
		o.rmempty = false;

		o = s.option(form.Flag, 'reply_via_pppoe', _('Return PPPoE Inbound Replies via PPPoE'), _('Keep replies to connections arriving on the WAN PPPoE interface (such as UPnP, PPPoE port forwards, or router-hosted WireGuard) on PPPoE instead of returning via MAP-E. Does not open ports or bypass the firewall. Requires exactly one WAN-zone PPPoE interface. Applying this change restarts WAN6 and MAP-E.'));
		o.default = o.disabled;
		o.rmempty = false;

		o = s.option(form.Flag, 'tcp_be_liberal', _('Liberal TCP Conntrack'), _('Set nf_conntrack_tcp_be_liberal=1 so that fw4 does not drop out-of-window TCP packets as invalid, which is common with flow offloading. Router-wide; applied without restarting MAP-E. Stop, or turning this off, restores the kernel default.'));
		o.default = o.disabled;
		o.rmempty = false;

		return m.render().then(function(formNode) {
			var labels = { config: _('Configuration'), status: _('Status'), forward: _('Port Forwarding') };
			self.tabPanels = {
				config: E('div', {}, [ formNode, self.renderActions(m) ]),
				status: E('div', { 'style': 'display:none' }, self.renderStatusPanel()),
				forward: E('div', { 'class': 'jp-forward', 'style': 'display:none' }, self.renderForwardPanel())
			};
			self.tabItems = {};
			var tabmenu = E('ul', { 'class': 'cbi-tabmenu' }, TABS.map(function(name) {
				self.tabItems[name] = E('li', { 'class': name === 'config' ? 'cbi-tab' : 'cbi-tab-disabled' }, [
					E('a', {
						'href': '#' + name,
						'click': function(ev) {
							ev.preventDefault();
							self.switchTab(name);
						}
					}, labels[name])
				]);
				return self.tabItems[name];
			}));

			self.activeTab = 'config';
			poll.add(L.bind(self.updateStatus, self), 10);

			// Reopen the tab named in the URL once the view is in the document.
			var initial = (window.location.hash || '').slice(1);
			if (initial !== 'config' && TABS.indexOf(initial) >= 0)
				window.setTimeout(function() { self.switchTab(initial); }, 0);

			return E('div', { 'class': 'cbi-map' }, [
				E('style', {}, VIEW_CSS),
				E('h2', {}, _('JP IPoE')),
				tabmenu
			].concat(TABS.map(function(name) { return self.tabPanels[name]; })));
		});
	},

	renderActions: function(map) {
		var self = this, readonly = this.canWrite === false;
		var button = function(label, style, title, handler) {
			return E('button', {
				'class': 'btn cbi-button ' + style,
				'title': title,
				'disabled': readonly ? '' : null,
				'click': ui.createHandlerFn(self, handler)
			}, label);
		};
		return E('div', { 'class': 'cbi-page-actions jp-actions' }, [
			readonly ? E('p', { 'class': 'jp-note' }, _('Read-only access: you can view the settings and status, but not apply or stop IPoE.')) : '',
			button(_('Save & Apply'), 'cbi-button-apply',
				_('Save the settings and run the setup. Nothing restarts when the running state already matches.'),
				function() { return self.applyIPoE(map, false); }),
			button(_('Force Reconnect'), 'cbi-button-action',
				_('Rerun the full setup even if nothing changed.'),
				function() { self.confirmReconnect(map); }),
			button(_('Stop IPoE'), 'cbi-button-negative',
				_('Tear down MAP-E. WAN6 is kept.'),
				function() { self.confirmStop(); })
		]);
	},

	switchTab: function(name) {
		if (!this.tabPanels)
			return;

		this.activeTab = name;
		TABS.forEach(function(tab) {
			this.tabPanels[tab].style.display = tab === name ? '' : 'none';
			this.tabItems[tab].className = tab === name ? 'cbi-tab' : 'cbi-tab-disabled';
		}, this);
		if (window.history && window.history.replaceState && window.location.hash !== '#' + name)
			window.history.replaceState(null, '', '#' + name);

		if (name === 'status')
			this.updateStatus();
		else if (name === 'forward') {
			this.loadForwards();
			this.loadForwardDevices();
		}
	},

	renderForwardPanel: function() {
		var self = this;
		var field = function(id, label, input, hidden) {
			return E('div', { 'id': id + '-field', 'class': 'jp-forward-field', 'style': hidden ? 'display:none;' : '' }, [
				E('label', { 'for': id }, label), input
			]);
		};
		return [
			E('section', { 'class': 'jp-forward-section' }, [
				E('div', { 'class': 'jp-forward-summary', 'aria-live': 'polite' }, [
					E('div', {}, [_('Public IPv4'), ': ', E('strong', { 'id': 'jp-forward-public', 'class': 'jp-forward-public' }, '—')]),
					E('p', { 'id': 'jp-forward-allocation' }, _('Loading...'))
				]),
				E('details', {}, [
					E('summary', {}, _('Assigned Port Ranges')),
					E('ul', { 'id': 'jp-forward-portsets', 'class': 'jp-forward-ranges', 'tabindex': '0' })
				])
			]),
			E('section', { 'class': 'jp-forward-section' }, [
				E('h3', {}, _('Add Port Forward')),
				this.canWrite === false ? E('p', { 'class': 'jp-forward-note' },
					_('Read-only access: you can view port forwards, but not add or delete them.')) : '',
				E('p', { 'class': 'jp-forward-note' }, _('Leave External Port empty to pick a free assigned port automatically. IPv6 has no port translation: clients connect to the device IPv6 address and service port.')),
				E('div', { 'class': 'jp-forward-selectors' }, [
					field('jp-forward-device', _('Device'), E('select', {
						'id': 'jp-forward-device', 'class': 'cbi-input-select',
						'change': function() { self.selectForwardDevice(); }
					}, [E('option', { 'value': '' }, _('Enter addresses manually'))])),
					field('jp-forward-family', _('IP version'), E('select', {
						'id': 'jp-forward-family', 'class': 'cbi-input-select',
						'change': function() { self.updateForwardFamily(); }
					}, [
						E('option', { 'value': 'ipv4' }, 'IPv4'),
						E('option', { 'value': 'ipv6' }, 'IPv6'),
						E('option', { 'value': 'dual' }, 'IPv4 + IPv6')
					]))
				]),
				E('p', { 'class': 'jp-forward-note' }, _('Choosing a device only fills in its current addresses. Rules are not bound to the MAC address and do not follow address changes, so use a static DHCP lease where possible.')),
				E('div', { 'class': 'jp-forward-fields' }, [
					field('jp-forward-proto', _('Protocol'), E('select', { 'id': 'jp-forward-proto', 'class': 'cbi-input-select' }, [
						E('option', { 'value': 'tcp' }, 'TCP'),
						E('option', { 'value': 'udp' }, 'UDP'),
						E('option', { 'value': 'tcpudp' }, 'TCP + UDP')
					])),
					field('jp-forward-ip', _('LAN IPv4 Address'), E('input', { 'id': 'jp-forward-ip', 'class': 'cbi-input-text', 'type': 'text', 'inputmode': 'decimal', 'required': '', 'placeholder': '192.168.1.10' })),
					field('jp-forward-ip6', _('Device IPv6 Address'), E('input', { 'id': 'jp-forward-ip6', 'class': 'cbi-input-text', 'type': 'text', 'list': 'jp-forward-ip6-options', 'required': '', 'disabled': '', 'placeholder': '2001:db8::10' }), true),
					E('datalist', { 'id': 'jp-forward-ip6-options' }),
					field('jp-forward-dest', _('Service Port'), E('input', { 'id': 'jp-forward-dest', 'class': 'cbi-input-text', 'type': 'number', 'min': 1, 'max': 65535, 'step': 1, 'required': '', 'placeholder': '8080' })),
					field('jp-forward-port', _('External Port'), E('input', { 'id': 'jp-forward-port', 'class': 'cbi-input-text', 'type': 'number', 'min': 1, 'max': 65535, 'step': 1, 'placeholder': _('Automatic') }))
				]),
				E('div', { 'class': 'jp-forward-actions' }, E('button', {
					'class': 'btn cbi-button cbi-button-positive',
					'disabled': this.canWrite === false ? '' : null,
					'click': function() {
						var family = document.getElementById('jp-forward-family').value;
						var fields = ['proto', 'dest'].concat(family !== 'ipv6' ? ['ip', 'port'] : [], family !== 'ipv4' ? ['ip6'] : []);
						if (!fields.every(function(id) { return document.getElementById('jp-forward-' + id).reportValidity(); }))
							return;
						var value = function(id) { return document.getElementById('jp-forward-' + id).value.trim(); };
						var commands = [];
						if (family !== 'ipv6')
							commands.push(['forward_add', value('proto'), value('ip'), value('dest'), value('port')]);
						if (family !== 'ipv4')
							commands.push(['forward_add6', value('proto'), value('ip6'), value('dest')]);
						self.confirmForward(commands);
					}
				}, _('Add Forward')))
			]),
			E('section', { 'class': 'jp-forward-section' }, [
				E('div', { 'class': 'jp-forward-heading' }, [
					E('h3', {}, _('Port Forwards')),
					E('button', { 'class': 'btn cbi-button', 'click': ui.createHandlerFn(self, function() {
						return Promise.all([self.loadForwards(), self.loadForwardDevices()]);
					}) }, _('Refresh'))
				]),
				E('p', { 'class': 'jp-forward-note' }, _('An active rule does not prove that the service is reachable from the Internet. Test from outside your network; NAT loopback is not provided.')),
				E('div', { 'id': 'jp-forward-rules', 'class': 'jp-forward-table' }, E('p', { 'class': 'jp-forward-empty' }, _('Loading...')))
			]),
			E('details', {}, [
				E('summary', {}, _('Checks and limitations')),
				E('ul', { 'class': 'jp-forward-checks' }, [
					_('IPv4: the external port must be one of the assigned MAP-E ports; the LAN service port can be any port.'),
					_('IPv4 targets must be on the main LAN subnet. Their external ports are reserved from outbound NAT; Reserved IPv4 Ports is not changed.'),
					_('If the public IPv4 address or the port allocation changes, affected IPv4 rules become inactive. Delete and recreate them.'),
					_('Local checks cover LAN routes, conflicts with other redirects, router services and outbound NAT, and duplicate IPv6 rules. Custom nftables rules, other firewall policies and the service itself are not checked.'),
					_('Stop UPnP (miniupnpd) before adding IPv4 rules.'),
					this.ipv6PersistNote()
				].map(function(text) { return E('li', {}, text); }))
			])
		];
	},

	// Required wording (CLAUDE.md): managed IPv6 rules outlive Stop and uninstall.
	ipv6PersistNote: function() {
		return _('IPv6 rules stay after MAP-E is stopped and after this package is uninstalled. Delete them here or under Firewall traffic rules, and recreate them if the device IPv6 address changes.');
	},

	updateForwardFamily: function() {
		var family = document.getElementById('jp-forward-family').value;
		['ip', 'port', 'ip6'].forEach(function(id) {
			var hidden = id === 'ip6' ? family === 'ipv4' : family === 'ipv6';
			document.getElementById('jp-forward-' + id + '-field').style.display = hidden ? 'none' : '';
			document.getElementById('jp-forward-' + id).disabled = hidden;
		});
	},

	loadForwardDevices: function() {
		var self = this;
		return getHostHints().then(function(devices) {
			self.forwardDevices = devices;
			var select = document.getElementById('jp-forward-device'), previous = select.value;
			select.textContent = '';
			select.appendChild(E('option', { 'value': '' }, _('Enter addresses manually')));
			Object.keys(self.forwardDevices).sort().forEach(function(mac) {
				var device = self.forwardDevices[mac];
				select.appendChild(E('option', { 'value': mac }, [device.name || '', mac, (device.ipaddrs || []).join(', ')].filter(Boolean).join(' — ')));
			});
			select.value = previous;
		}).catch(function() {
			ui.addNotification(null, E('p', _('Unable to load devices. Enter addresses manually.')), 'warning');
		});
	},

	selectForwardDevice: function() {
		var device = (this.forwardDevices || {})[document.getElementById('jp-forward-device').value];
		if (!device)
			return;
		var ipv6 = (device.ip6addrs || []).filter(function(ip) { return /^[23][0-9a-f]{3}:/i.test(ip); });
		document.getElementById('jp-forward-ip').value = (device.ipaddrs || [])[0] || '';
		document.getElementById('jp-forward-ip6').value = ipv6[0] || '';
		var list = document.getElementById('jp-forward-ip6-options');
		list.textContent = '';
		ipv6.forEach(function(ip) { list.appendChild(E('option', { 'value': ip })); });
	},

	forwardEndpoint: function(address, port) {
		return (address.indexOf(':') >= 0 ? '[' + address + ']' : address) + ':' + port;
	},

	forwardState: function(rule) {
		if (rule.inspection_failed)
			return _('Firewall state unavailable');
		if (rule.pending_remove)
			return _('Removal pending; delete again');
		return rule.active ? _('Active') : _('Inactive (tunnel down, allocation changed or local check failed)');
	},

	loadForwards: function() {
		var self = this;
		return this.execSetup(['forward_list']).then(function(res) {
			if (res.code !== 0)
				throw self.commandError(res, _('Could not load port forwards'));
			var data = JSON.parse(res.stdout);
			var ranges = (data.portsets || '').trim().split(/\s+/).filter(Boolean);
			var ports = (self.parsePortRanges(ranges.join(' ')) || { ports: 0 }).ports;
			document.getElementById('jp-forward-public').textContent = data.public_ip || '—';
			document.getElementById('jp-forward-allocation').textContent = data.up
				? fmt(_('MAP-E connected · %d assigned ports in %d ranges'), ports, ranges.length)
				: _('MAP-E is down. IPv4 forwarding needs MAP-E; IPv6 uses the native connection.');
			var rangeList = document.getElementById('jp-forward-portsets');
			rangeList.textContent = '';
			ranges.forEach(function(range) { rangeList.appendChild(E('li', {}, range)); });
			if (!ranges.length)
				rangeList.appendChild(E('li', {}, _('Not assigned')));
			var table = E('table', { 'class': 'table cbi-section-table' }, [
				E('tr', { 'class': 'tr table-titles' }, [_('IP version'), _('Protocol'), _('Public Endpoint'), _('LAN Endpoint'), _('Status'), _('Actions')].map(function(label) {
					return E('th', { 'class': 'th', 'scope': 'col' }, label);
				}))
			]);
			(data.rules || []).forEach(function(rule) {
				table.appendChild(E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td' }, rule.family === 'ipv6' ? 'IPv6' : 'IPv4'),
					E('td', { 'class': 'td' }, rule.proto === 'tcpudp' ? 'TCP + UDP' : rule.proto.toUpperCase()),
					E('td', { 'class': 'td' }, self.forwardEndpoint(rule.public_ip, rule.external_port)),
					E('td', { 'class': 'td' }, self.forwardEndpoint(rule.internal_ip, rule.internal_port)),
					E('td', { 'class': 'td' }, self.forwardState(rule)),
					E('td', { 'class': 'td' }, E('button', {
						'class': 'btn cbi-button cbi-button-negative',
						'disabled': self.canWrite === false ? '' : null,
						'click': function() { self.confirmForward(['forward_remove', rule.id], rule); }
					}, _('Delete')))
				]));
			});
			var container = document.getElementById('jp-forward-rules');
			container.textContent = '';
			container.appendChild(data.rules && data.rules.length ? table : E('p', { 'class': 'jp-forward-empty' }, _('No port forwards yet.')));
		}).catch(function(e) {
			var allocation = document.getElementById('jp-forward-allocation');
			if (allocation)
				allocation.textContent = _('Refresh failed; the list may be out of date.');
			self.notifyError(e);
		});
	},

	confirmForward: function(args, rule) {
		var self = this;
		if (this.forwardBusy) {
			ui.addTimeLimitedNotification(null, E('p', _('A port forwarding change is in progress. Please wait.')), 5000, 'info');
			return;
		}
		if (!this.requireWrite())
			return;
		var commands = Array.isArray(args[0]) ? args : [args];
		var adding = commands[0][0] !== 'forward_remove';
		var ipv6 = (rule && rule.family === 'ipv6') || commands.some(function(command) { return command[0] === 'forward_add6'; });
		var proto = rule ? rule.proto : commands[0][1];
		var endpoint = rule
			? self.forwardEndpoint(rule.public_ip, rule.external_port) + ' → ' + self.forwardEndpoint(rule.internal_ip, rule.internal_port)
			: commands.map(function(command) {
				return command[0] === 'forward_add6'
					? 'IPv6: ' + self.forwardEndpoint(command[2], command[3])
					: 'IPv4: ' + (command[4] || _('Automatic port')) + ' → ' + self.forwardEndpoint(command[2], command[3]);
			}).join(' / ');
		ui.showModal(adding ? _('Add Port Forward') : _('Delete Port Forward'), [
			E('p', {}, (proto === 'tcpudp' ? 'TCP + UDP' : proto.toUpperCase()) + ': ' + endpoint),
			E('p', {}, adding
				? _('This exposes the LAN service to the Internet. Secure the service first; local checks cannot guarantee that it stays reachable.')
				: _('Only this rule is deleted. Existing sessions or other firewall rules may still allow access.')),
			E('p', {}, _('MAP-E is not restarted and existing connections are kept.')),
			ipv6 ? E('p', {}, self.ipv6PersistNote()) : '',
			commands.length > 1 ? E('p', {}, _('IPv4 and IPv6 are saved as two separate rules, IPv4 first. If IPv4 fails, IPv6 is not added; a rule that was already saved is kept. Check the list before retrying.')) : '',
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Cancel')),
				' ',
				E('button', {
					'class': 'btn cbi-button ' + (adding ? 'cbi-button-positive' : 'cbi-button-negative'),
					'click': ui.createHandlerFn(self, function() {
						if (self.forwardBusy)
							return;
						self.forwardBusy = true;
						return commands.reduce(function(pending, command) {
							return pending.then(function() {
								return self.execSetup(command).then(function(res) {
									if (res.code !== 0)
										throw self.commandError(res, adding ? _('Could not add the port forward') : _('Could not delete the port forward'));
									var message = _('Port forward deleted.'), result = null;
									if (adding) {
										// Exit code 0 already means the rule was saved.
										try { result = JSON.parse(res.stdout); } catch (e) { /* reported below */ }
										message = result && result.public_ip
											? fmt(_('Port forward added: %s'), self.forwardEndpoint(result.public_ip, result.external_port))
											: _('Port forward added. Check the list for its public endpoint.');
									}
									ui.addTimeLimitedNotification(null, E('p', message), 5000, 'info');
								});
							});
						}, Promise.resolve()).catch(function(e) {
							if (commands.length > 1)
								ui.addNotification(null, E('p', _('Some changes may have been saved. Check the list before retrying.')), 'error');
							self.notifyError(e);
						}).then(function() {
							self.forwardBusy = false;
							ui.hideModal();
							return self.loadForwards();
						});
					})
				}, adding ? _('Add') : _('Delete'))
			])
		]);
	},

	previewParams: function() {
		var self = this;
		var out = document.getElementById('jp-preview-out');
		var show = function(node) {
			if (!out)
				return;
			out.textContent = '';
			out.appendChild(node);
		};
		show(E('p', { 'class': 'spinning' }, _('Looking up parameters...')));

		return this.execSetup(['resolve']).then(function(res) {
			if (res.code !== 0 || !res.stdout) {
				show(E('p', { 'class': 'jp-error-text' },
					self.extractErrorLines(res.stderr).join('\n') || _('Could not look up the parameters.')));
				return;
			}
			var p = {};
			res.stdout.split(/\n/).forEach(function(line) {
				var mm = line.match(/^JP_AUTO_(\w+)='?([^']*)'?/);
				if (mm) p[mm[1]] = mm[2];
			});
			var prefix = function(addr, len) { return (addr || '-') + (len ? '/' + len : ''); };
			show(E('table', { 'class': 'table' }, [
				[ _('BR Address'), p.BR || '-' ],
				[ _('IPv4 Prefix'), prefix(p.IPADDR, p.IP4PREFIXLEN) ],
				[ _('IPv6 Prefix'), prefix(p.IP6PREFIX, p.IP6PREFIXLEN) ],
				[ _('EA-bits Length'), p.EALEN || '-' ],
				[ _('PSID Length'), p.PSIDLEN || '-' ],
				[ _('PSID Offset'), p.OFFSET || '-' ]
			].map(function(row) {
				return E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td left', 'style': 'width:40%' }, row[0]),
					E('td', { 'class': 'td left jp-mono' }, row[1])
				]);
			})));
		}).catch(function(e) {
			show(E('p', { 'class': 'jp-error-text' }, fmt(_('Could not run the setup script: %s'), e.message || e)));
		});
	},

	renderStatusPanel: function() {
		var fields = this.statusFields();
		var table = function(group) {
			return E('table', { 'class': 'table', 'style': 'table-layout:fixed;width:100%;overflow-wrap:anywhere;' },
				fields.filter(function(field) { return field.group === group; }).map(function(field) {
					return E('tr', { 'class': 'tr' }, [
						E('td', { 'class': 'td left', 'style': 'width:33%' }, field.label),
						field.id === 's-port-info'
							? E('td', { 'class': 'td left' }, E('details', {}, [
								E('summary', { 'id': 's-port-info-summary', 'style': 'cursor:pointer;' }, _('Unavailable')),
								// Refresh only this value, preserving the disclosure's open state.
								E('div', { 'id': field.id, 'tabindex': '0', 'aria-label': field.label,
									'style': 'margin-top:.5rem;max-height:12rem;overflow:auto;overflow-wrap:anywhere;white-space:pre-wrap;font-family:monospace;' }, '-')
							]))
							: E('td', { 'class': 'td left', 'id': field.id }, '-')
					]);
				}));
		};
		return [
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('Connection')),
				table('connection')
			]),
			E('div', { 'class': 'cbi-section', 'id': 'jp-snat-section', 'style': 'display:none' }, [
				E('h3', {}, _('Kernel Module SNAT')),
				E('p', { 'class': 'cbi-section-descr' }, _('Cumulative since the module was loaded; mapped connections are not open connections. Extended searches mean the first candidate ports were busy. A failed allocation is a new connection that got no port.')),
				table('snat')
			]),
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('Connection Tracking')),
				E('p', { 'class': 'cbi-section-descr' }, _('These counters cover the whole router and are cumulative. They do not measure MAP-E port usage or Internet packet loss, so compare readings over time. Unavailable means the value could not be read, not zero.')),
				table('conntrack')
			]),
			E('div', { 'class': 'cbi-page-actions jp-actions' }, [
				E('span', { 'id': 'jp-status-updated', 'class': 'jp-status-updated', 'aria-live': 'polite' }, ''),
				E('button', {
					'class': 'btn cbi-button cbi-button-action',
					'click': ui.createHandlerFn(this, function() {
						return this.updateStatus();
					})
				}, _('Refresh'))
			])
		];
	},

	updateStatus: function() {
		// Skip the polled status exec while the Status tab is inactive: the
		// poll stays registered but does no work, avoiding a process spawn +
		// ubus round-trips every 10s while the user sits on Config.
		// switchTab() calls this directly on entering Status, so display stays
		// instant.
		if (this.activeTab !== 'status')
			return Promise.resolve();

		var stamp = function(text) {
			var el = document.getElementById('jp-status-updated');
			if (el)
				el.textContent = text;
		};
		return this.execSetup(['status']).then(function(res) {
			if (res.code !== 0 || !res.stdout)
				throw new Error('Status unavailable');
			var data = JSON.parse(res.stdout);
			if (!data || typeof data !== 'object' || Array.isArray(data) ||
				(data.mape_state !== 'up' && data.mape_state !== 'down'))
				throw new Error('Invalid status response');
			this.statusFields().forEach(function(field) {
				var v = field.get(data);
				this.setField(field.id, v.text, v.ok, v.bold);
			}, this);
			var snatSection = document.getElementById('jp-snat-section');
			if (snatSection)
				snatSection.style.display = data.snat_backend === 'kmod' ? '' : 'none';
			stamp(fmt(_('Updated at %s'), new Date().toLocaleTimeString()));
		}.bind(this)).catch(function() {
			// Do not leave an old successful snapshot looking current after an
			// exec/parse failure, or create a notification on every failed poll.
			this.statusFields().forEach(function(field) {
				this.setField(field.id, _('Unavailable'));
			}, this);
			stamp(_('Could not read the status.'));
		}.bind(this));
	},

	setField: function(id, text, isOk, isBold) {
		var el = document.getElementById(id);
		if (!el)
			return;

		el.textContent = text || '-';
		if (id === 's-port-info') {
			var summary = document.getElementById('s-port-info-summary');
			if (summary)
				summary.textContent = this.portRangeSummary(text);
		}
		el.style.color = isOk === true ? '#4caf50' : isOk === false ? '#f44336' : '';
		el.style.fontWeight = isBold === true ? 'bold' : 'normal';
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
