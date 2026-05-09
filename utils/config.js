// 全局环境配置：切换生产/测试只改这里一处
const ENV = {
  CURRENT: 'prod1',

  prod1: {
    BASE_URL: 'https://tianshuchain.cn',
    LABEL: '生产1（Odoo18 稳定版，客户实际在用）'
  },
  test3: {
    BASE_URL: 'http://192.168.0.17:19069',
    LABEL: '测试3（Odoo19 联调环境）'
  }
};

const cfg = ENV[ENV.CURRENT];

// 登录账号配置：
//   normal           - 默认正常账号
//   image_accel_test - 图片加速灰度测试账号，capability 返回 cloud_direct_upload
//   image_oldpath_test - 老链路专用测试账号，capability 返回 multipart_to_odoo
const ACCOUNT = {
  CURRENT: 'image_accel_test',


  normal: {
    EMAIL: 'feat_admin_0413@example.com',
    PASSWORD: 'Temp123456',
    LABEL: '正常账号'
  },
  image_accel_test: {
    EMAIL: 'image_accel_tester_20260429@example.com',
    PASSWORD: 'ImgAccelSSBH6NEuKkkQ!',
    LABEL: '图片加速灰度测试账号 (user_id=17)'
  },
  image_oldpath_test: {
    EMAIL: 'image_oldpath_tester_20260429@example.com',
    PASSWORD: 'OldPathgY9y6eQykkOVRj!',
    LABEL: '老链路 multipart 测试账号'
  }
};

const acc = ACCOUNT[ACCOUNT.CURRENT];

const DB_NAME = 'odoo_logistics_prod';

const DEFAULT_CAPABILITY = {
  image_accel_enabled: false,
  upload_mode: 'multipart_to_odoo',
  max_upload_bytes: 10 * 1024 * 1024,
  accept_mime_types: ['image/jpeg', 'image/png', 'image/webp', 'image/bmp']
};

module.exports = {
  BASE_URL: cfg.BASE_URL,
  ENV_LABEL: cfg.LABEL,
  ENV_NAME: ENV.CURRENT,
  DB_NAME,
  LOGIN_EMAIL: acc.EMAIL,
  LOGIN_PASSWORD: acc.PASSWORD,
  ACCOUNT_LABEL: acc.LABEL,
  ACCOUNT_NAME: ACCOUNT.CURRENT,
  DEFAULT_CAPABILITY
};
