// pages/role/role.js
Page({
  goDriver() {
    wx.navigateTo({ url: '/pages/index/index?role=driver' });
  },
  goWarehouse() {
    wx.navigateTo({ url: '/pages/warehouse/warehouse' });
  }
});
