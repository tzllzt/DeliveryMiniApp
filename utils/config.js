// 多企业（多租户）配置
const TENANTS = {
  hq: {
    name: '总部',
    baseUrl: 'https://hq.tianshuchain.cn',
    db: 'tenant_hq',
    accounts: {
      admin:  { email: 'admin',        password: '95209520', label: '总部管理员' },
      driver01: { email: 'hq_driver_01', password: '95209520', label: '公共司机 01' },
      driver02: { email: 'hq_driver_02', password: '95209520', label: '公共司机 02' },
      driver03: { email: 'hq_driver_03', password: '95209520', label: '公共司机 03' }
    },
    defaultAccount: 'driver01'
  },
  kebi: {
    name: '科比',
    baseUrl: 'http://kebi.tianshuchain.cn',
    db: 'tenant_kebi',
    accounts: {
      admin: { email: 'admin', password: '95209520', label: '管理员' }
    },
    defaultAccount: 'admin'
  },
  template: {
    name: '模板',
    baseUrl: 'http://template.tianshuchain.cn',
    db: 'tenant_template',
    accounts: {
      admin: { email: 'admin', password: '95209520', label: '管理员' }
    },
    defaultAccount: 'admin'
  }
};

// 可变状态 — 所有 require('./config') 的模块共享同一个引用
const state = {
  BASE_URL: '',
  DB_NAME: '',
  LOGIN_EMAIL: '',
  LOGIN_PASSWORD: '',
  ACCOUNT_LABEL: '',
  CURRENT_TENANT: null,
  DEFAULT_CAPABILITY: {
    image_accel_enabled: false,
    upload_mode: 'multipart_to_odoo',
    max_upload_bytes: 10 * 1024 * 1024,
    accept_mime_types: ['image/jpeg', 'image/png', 'image/webp', 'image/bmp']
  }
};

function switchTenant(tenantKey, accountKey) {
  var t = TENANTS[tenantKey];
  if (!t) return false;
  var a = t.accounts[accountKey || t.defaultAccount];
  if (!a) return false;
  state.BASE_URL = t.baseUrl;
  state.DB_NAME = t.db;
  state.LOGIN_EMAIL = a.email;
  state.LOGIN_PASSWORD = a.password;
  state.ACCOUNT_LABEL = t.name + ' - ' + a.label;
  state.CURRENT_TENANT = tenantKey;
  wx.setStorageSync('current_tenant', tenantKey);
  wx.setStorageSync('current_account', accountKey || t.defaultAccount);
  return true;
}

function initTenant() {
  var tenantKey = wx.getStorageSync('current_tenant') || 'hq';
  var accountKey = wx.getStorageSync('current_account') || 'driver01';
  switchTenant(tenantKey, accountKey);
}

module.exports = state;
module.exports.switchTenant = switchTenant;
module.exports.initTenant = initTenant;
module.exports.TENANTS = TENANTS;
