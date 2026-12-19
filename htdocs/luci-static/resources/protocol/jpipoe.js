'use strict';
'require form';
'require network';

// The jpipoe section is written by jp-ipoe-setup from the JP IPoE page. This
// only lets Network > Interfaces recognise the protocol, its map-<section>
// tunnel and the handler's error codes.
network.registerPatternVirtual(/^map-.+$/);
network.registerErrorCode('INVALID_MAP_RULE', _('MAP rule is invalid'));
network.registerErrorCode('NO_MATCHING_PD', _('No matching prefix delegation'));
network.registerErrorCode('INVALID_PORTSETS', _('Cannot install the MAP-E SNAT rules'));
network.registerErrorCode('CE_DAD_FAILED', _('The MAP-E CE address failed duplicate address detection'));
network.registerErrorCode('CE_DAD_LISTENER_FAILED', _('Cannot watch duplicate address detection of the MAP-E CE address'));

return network.registerProtocol('jpipoe', {
	getI18n: function() {
		return _('JP IPoE MAP-E');
	},

	getIfname: function() {
		return this._ubus('l3_device') || 'map-' + this.sid;
	},

	getPackageName: function() {
		return 'luci-app-jp-ipoe';
	},

	isFloating: function() {
		return true;
	},

	isVirtual: function() {
		return true;
	},

	getDevices: function() {
		return null;
	},

	containsDevice: function(ifname) {
		return (network.getIfnameOf(ifname) == this.getIfname());
	},

	renderFormOptions: function(s) {
		var o = s.taboption('general', form.DummyValue, '_jp_ipoe', _('Configuration'));
		o.href = L.url('admin/network/jp_ipoe');
		o.cfgvalue = function() {
			return _('JP IPoE manages this interface. Change its settings on the JP IPoE page.');
		};
	}
});
