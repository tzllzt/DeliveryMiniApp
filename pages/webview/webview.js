// 通用 web-view 壳子页，用于打开门店指引等外链（如腾讯文档）
// 注意：要真正能打开外链，需在微信小程序后台"业务域名"里配置目标域名（如 docs.qq.com）
Page({
  data: { url: '' },
  onLoad(options) {
    const url = decodeURIComponent(options.url || '');
    if (!url) {
      wx.showToast({ title: '链接为空', icon: 'none' });
      return;
    }
    wx.setNavigationBarTitle({ title: options.title ? decodeURIComponent(options.title) : '门店指引' });
    this.setData({ url });
  }
});
