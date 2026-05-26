// 多企业（多租户）配置
const TENANTS = {
  current: {
    name: '当前',
    baseUrl: 'https://tianshuchain.cn',
    db: 'odoo_logistics_prod',
    account: { email: 'feat_admin_0413@example.com', password: 'Temp123456', label: '管理员' }
  },
  hq: {
    name: '总部',
    baseUrl: 'https://hq.tianshuchain.cn',
    db: 'tenant_hq',
    account: { email: 'admin', password: '95209520', label: '管理员' }
  },
  kebi: {
    name: '科比',
    baseUrl: 'http://kebi.tianshuchain.cn',
    db: 'tenant_kebi',
    account: { email: 'admin', password: '95209520', label: '管理员' }
  },
  template: {
    name: '模板',
    baseUrl: 'http://template.tianshuchain.cn',
    db: 'tenant_template',
    account: { email: 'admin', password: '95209520', label: '管理员' }
  }
};

var state = {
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

function switchTenant(tenantKey, password) {
  var t = TENANTS[tenantKey];
  if (!t) return false;
  state.BASE_URL = t.baseUrl;
  state.DB_NAME = t.db;
  state.LOGIN_EMAIL = t.account.email;
  state.LOGIN_PASSWORD = password;
  state.ACCOUNT_LABEL = t.name + ' - ' + t.account.label;
  state.CURRENT_TENANT = tenantKey;
  wx.setStorageSync('current_tenant', tenantKey);
  return true;
}

function verifyPassword(tenantKey, password) {
  var t = TENANTS[tenantKey];
  return t && t.account.password === password;
}

module.exports = state;
module.exports.switchTenant = switchTenant;
module.exports.verifyPassword = verifyPassword;
module.exports.TENANTS = TENANTS;
