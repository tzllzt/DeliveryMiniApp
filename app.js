// app.js
const { ensureCapability } = require('./utils/imageUploader')
const config = require('./utils/config')

App({
  onLaunch() {
    config.initTenant();
    // 展示本地存储能力
    const logs = wx.getStorageSync('logs') || []
    logs.unshift(Date.now())
    wx.setStorageSync('logs', logs)

    // 登录
    wx.login({
      success: res => {
        // 发送 res.code 到后台换取 openId, sessionKey, unionId
      }
    })

    // 预热图片上传 capability（失败兜底为 multipart_to_odoo，不阻塞启动）
    ensureCapability(() => ({ 'Content-Type': 'application/json' }))
  },
  globalData: {
    userInfo: null
  }
})
