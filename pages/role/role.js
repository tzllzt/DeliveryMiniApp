// pages/role/role.js
Page({
  data: {
    showAdminModal: false,
    adminPwd: ''
  },

  goDriver() {
    wx.navigateTo({ url: '/pages/index/index?role=driver' });
  },
  
  goWarehouse() {
    wx.navigateTo({ url: '/pages/warehouse/warehouse' });
  },
  
  goAdmin() {
    this.setData({ 
      showAdminModal: true,
      adminPwd: ''
    });
  },

  closeAdminModal() {
    this.setData({ showAdminModal: false });
  },

  onAdminPwdInput(e) {
    this.setData({ adminPwd: e.detail.value });
  },

  onAdminVerify() {
    const pwd = this.data.adminPwd;
    if (!pwd) {
      return wx.showToast({ title: '请输入密码', icon: 'none' });
    }
    
    // 管理员验证逻辑
    if (pwd === '95209520') {
      this.setData({ showAdminModal: false });
      wx.navigateTo({ url: '/pages/index/index?role=admin' });
    } else {
      wx.showToast({ title: '密码错误', icon: 'none' });
    }
  }
});
