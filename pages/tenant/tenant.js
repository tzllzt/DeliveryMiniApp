var config = require('../../utils/config');

Page({
  data: {
    tenants: [],
    skipHint: ''
  },

  onLoad: function () {
    var tenants = config.TENANTS;
    var list = [];
    for (var key in tenants) {
      if (tenants.hasOwnProperty(key)) {
        list.push({
          key: key,
          name: tenants[key].name,
          baseUrl: tenants[key].baseUrl,
          accountCount: Object.keys(tenants[key].accounts).length
        });
      }
    }
    this.setData({ tenants: list });

    // 如果之前选过企业，提示可以直接跳过
    var lastTenant = wx.getStorageSync('current_tenant');
    if (lastTenant && tenants[lastTenant]) {
      this.setData({
        skipHint: '上次选择：' + tenants[lastTenant].name + '，点下方直接进入'
      });
    }
  },

  onSelectTenant: function (e) {
    var key = e.currentTarget.dataset.key;
    var tenant = config.TENANTS[key];
    if (!tenant) return;

    // 只有一个账号则直接用，多个则取第一个
    var accounts = tenant.accounts;
    var firstKey = Object.keys(accounts)[0];
    if (!firstKey) {
      wx.showToast({ title: '该企业暂无可用账号', icon: 'none' });
      return;
    }

    if (config.switchTenant(key, firstKey)) {
      wx.reLaunch({ url: '/pages/role/role' });
    } else {
      wx.showToast({ title: '切换失败，请重试', icon: 'none' });
    }
  }
});
