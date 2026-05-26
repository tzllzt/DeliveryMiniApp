var config = require('../../utils/config');

Page({
  data: {
    tenants: [],
    showModal: false,
    selectedTenant: null,
    selectedName: '',
    selectedEmail: '',
    password: '',
    lastTenant: ''
  },

  onLoad: function () {
    var tenants = config.TENANTS;
    var list = [];
    for (var key in tenants) {
      if (tenants.hasOwnProperty(key)) {
        list.push({
          key: key,
          name: tenants[key].name,
          baseUrl: tenants[key].baseUrl
        });
      }
    }
    var lastTenant = wx.getStorageSync('current_tenant') || '';
    this.setData({
      tenants: list,
      lastTenant: lastTenant
    });
  },

  onSelectTenant: function (e) {
    var key = e.currentTarget.dataset.key;
    var tenant = config.TENANTS[key];
    if (!tenant) return;

    this.setData({
      showModal: true,
      selectedTenant: key,
      selectedName: tenant.name,
      selectedEmail: tenant.account.email,
      password: ''
    });
  },

  onPasswordInput: function (e) {
    this.setData({ password: e.detail.value });
  },

  onConfirmLogin: function () {
    var pwd = this.data.password.trim();
    if (!pwd) {
      wx.showToast({ title: '请输入密码', icon: 'none' });
      return;
    }
    if (!config.verifyPassword(this.data.selectedTenant, pwd)) {
      wx.showToast({ title: '密码错误', icon: 'none' });
      return;
    }
    config.switchTenant(this.data.selectedTenant, pwd);
    this.setData({ showModal: false });
    wx.reLaunch({ url: '/pages/role/role' });
  },

  onCloseModal: function () {
    this.setData({ showModal: false, password: '' });
  }
});
