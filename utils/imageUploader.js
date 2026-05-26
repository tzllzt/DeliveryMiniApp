// capability-driven 图片上传：
// - 当前生产：multipart_to_odoo（create-evidence + multipart upload）
// - 未来加速：cloud_direct_upload（init-upload + 云直传 + complete-upload）
// 切换由后端 capability 接口决定，前端代码不动。
const config = require('./config');

let _capability = null;
let _capabilityFetching = null;

function ensureCapability(getHeader) {
  if (_capability) return Promise.resolve(_capability);
  if (_capabilityFetching) return _capabilityFetching;

  _capabilityFetching = new Promise((resolve) => {
    wx.request({
      url: `${config.BASE_URL}/api/mini/logistics/images/capability`,
      method: 'GET',
      header: typeof getHeader === 'function' ? getHeader() : { 'Content-Type': 'application/json' },
      timeout: 3000,
      success: (res) => {
        if (res && res.statusCode === 200 && res.data && res.data.ok && res.data.data) {
          _capability = Object.assign({}, config.DEFAULT_CAPABILITY, res.data.data);
          console.log('[capability] 后端返回:', _capability);
        } else {
          _capability = config.DEFAULT_CAPABILITY;
          console.warn('[capability] 后端响应异常，兜底走默认:', _capability, res && res.statusCode);
        }
        resolve(_capability);
      },
      fail: (err) => {
        _capability = config.DEFAULT_CAPABILITY;
        console.warn('[capability] 请求失败，兜底走默认:', _capability, err && err.errMsg);
        resolve(_capability);
      }
    });
  }).then((cap) => {
    _capabilityFetching = null;
    return cap;
  });

  return _capabilityFetching;
}

// 单张图上传（按 capability 自动选分支）
function uploadOnePhoto({ traceEventId, filePath, getHeader, uploadRole }) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    wx.getFileSystemManager().getFileInfo({
      filePath,
      success: (info) => resolve(info.size || 0),
      fail: () => resolve(0)
    });
  }).then((sizeBytes) => {
    const sizeKB = (sizeBytes / 1024).toFixed(0);
    return ensureCapability(getHeader).then((cap) => {
      const branch = cap.upload_mode === 'cloud_direct_upload' ? 'cloud' : 'multipart';
      const tUpload = Date.now();
      const p = (branch === 'cloud')
        ? _uploadViaCloud({ traceEventId, filePath, getHeader, cap, uploadRole })
        : _uploadViaMultipart({ traceEventId, filePath, getHeader, uploadRole });
      return p.then((result) => {
        console.log(`[upload-time] mode=${branch} size=${sizeKB}KB upload=${Date.now() - tUpload}ms total=${Date.now() - t0}ms key=${result.image_access_key || ''}`);
        return result;
      });
    });
  });
}

// 现状分支：create-evidence + multipart 上传到 Odoo
function _uploadViaMultipart({ traceEventId, filePath, getHeader, uploadRole }) {
  return new Promise((resolve, reject) => {
    wx.request({
      url: `${config.BASE_URL}/api/mini/logistics/evidences`,
      method: 'POST',
      header: getHeader('application/json'),
      data: { 
        trace_id: traceEventId, 
        evidence_type: 'image',
        upload_role: uploadRole || 'unknown'
      },
      success: (res2) => {
        const b2 = res2.data;
        if (!b2 || !b2.ok) {
          return reject(new Error((b2 && (b2.message || b2.error)) || `证据创建失败 [${res2.statusCode}]`));
        }
        const evidenceId = b2.data.evidence_id;
        wx.uploadFile({
          url: `${config.BASE_URL}/api/mini/logistics/evidences/${evidenceId}/images`,
          filePath,
          name: 'file',
          header: getHeader(),
          success: (res3) => {
            let body;
            try { body = JSON.parse(res3.data); } catch (e) { body = null; }
            if (!body || !body.ok) {
              return reject(new Error((body && (body.message || body.error)) || `图片上传失败 [${res3.statusCode}]`));
            }
            const accessKey = body.data.image_access_key || '';
            // 关键：Multipart 模式现在也需要 complete-upload 来“转正”临时文件，
            // 否则 Odoo 会在一段时间后清理掉未转正的附件，导致小程序和后台都变空白。
            return _completeUploadWithRetry(accessKey, getHeader).then(() => {
              // 进一步获取转正后的永久预览 URL
              return new Promise((resolve2) => {
                wx.request({
                  url: `${config.BASE_URL}/api/mini/logistics/images/${accessKey}/preview-url`,
                  method: 'GET',
                  header: getHeader('application/json'),
                  success: (res4) => {
                    const previewData = (res4.data && res4.data.ok) ? res4.data.data : {};
                    resolve({
                      image_access_key: accessKey,
                      preview_url: previewData.preview_url || body.data.preview_url || '',
                      full_url: previewData.full_url || body.data.full_url || '',
                      evidence_id: evidenceId,
                      storage_status: previewData.selected_storage || body.data.state || 'available'
                    });
                  },
                  fail: () => {
                    // 即使获取永久 URL 失败，也先返回已有的临时 URL 兜底
                    resolve({
                      image_access_key: accessKey,
                      preview_url: body.data.preview_url || '',
                      full_url: body.data.full_url || '',
                      evidence_id: evidenceId,
                      storage_status: body.data.state || 'available'
                    });
                  }
                });
              });
            }).catch((err) => {
              console.warn('[upload] Multipart finalize failed:', err);
              resolve({
                image_access_key: accessKey,
                preview_url: body.data.preview_url || '',
                full_url: body.data.full_url || '',
                evidence_id: evidenceId,
                storage_status: body.data.state || 'available'
              });
            });
          },
          fail: (e) => reject(new Error(`图片上传网络异常: ${e && e.errMsg}`))
        });
      },
      fail: (e) => reject(new Error(`证据创建网络异常: ${e && e.errMsg}`))
    });
  });
}

// 云直传分支（里程碑1：init-upload + OSS POST_FORM 直传，complete-upload 留到里程碑2）
const MIME_BY_EXT = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg',
  png: 'image/png', webp: 'image/webp', bmp: 'image/bmp'
};

function _uploadViaCloud({ traceEventId, filePath, getHeader, cap, uploadRole }) {
  return new Promise((resolve, reject) => {
    wx.getFileSystemManager().getFileInfo({
      filePath,
      success: (info) => resolve(info),
      fail: (e) => reject(new Error(`读取文件信息失败: ${e && e.errMsg}`))
    });
  }).then((fileInfo) => {
    const ext = ((filePath.match(/\.([a-z0-9]+)$/i) || [])[1] || 'jpg').toLowerCase();
    const mime_type = MIME_BY_EXT[ext] || 'image/jpeg';
    const filename = `mini_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;

    return new Promise((resolve, reject) => {
      wx.request({
        url: `${config.BASE_URL}/api/mini/logistics/images/init-upload`,
        method: 'POST',
        header: getHeader('application/json'),
        data: {
          filename,
          mime_type,
          file_size: fileInfo.size,
          business_ref: { 
            trace_event_id: traceEventId,
            upload_role: uploadRole || 'unknown'
          }
        },
        success: (res) => {
          if (res.statusCode === 200 && res.data && res.data.ok && res.data.data) {
            console.log('[init-upload] 成功:', res.data.data);
            resolve(res.data.data);
          } else {
            reject(new Error(`init-upload 失败 [${res.statusCode}]: ${(res.data && (res.data.message || res.data.error)) || JSON.stringify(res.data)}`));
          }
        },
        fail: (e) => reject(new Error(`init-upload 网络异常: ${e && e.errMsg}`))
      });
    });
  }).then((initData) => {
    if (initData.upload_method !== 'POST_FORM') {
      return Promise.reject(new Error(`暂不支持 upload_method=${initData.upload_method}，当前只实现 POST_FORM`));
    }
    return new Promise((resolve, reject) => {
      wx.uploadFile({
        url: initData.upload_url,
        filePath,
        name: 'file',
        formData: initData.form_fields || {},
        success: (res) => {
          // OSS POST_FORM 成功返回 204（无响应体），少数配置下返回 200
          if (res.statusCode === 204 || res.statusCode === 200) {
            console.log('[OSS 直传] 成功 statusCode=', res.statusCode, 'access_key=', initData.image_access_key);
            resolve(initData.image_access_key);
          } else {
            reject(new Error(`OSS 直传失败 [${res.statusCode}]: ${res.data}`));
          }
        },
        fail: (e) => reject(new Error(`OSS 直传网络异常: ${e && e.errMsg}`))
      });
    });
  }).then((accessKey) => {
    // Step 4: complete-upload（写图片资产记录；按佩楠建议失败重试 1 次同 access_key，不回退老上传）
    return _completeUploadWithRetry(accessKey, getHeader).then(() => accessKey);
  }).then((accessKey) => {
    // Step 5: preview-url（拿展示 URL；后端按 selected_storage 返回 cloud 或 local 地址）
    return new Promise((resolve, reject) => {
      wx.request({
        url: `${config.BASE_URL}/api/mini/logistics/images/${accessKey}/preview-url`,
        method: 'GET',
        header: getHeader('application/json'),
        success: (res) => {
          if (res.statusCode === 200 && res.data && res.data.ok && res.data.data) {
            console.log('[preview-url] 成功:', res.data.data);
            resolve({ accessKey, data: res.data.data });
          } else {
            reject(new Error(`preview-url 失败 [${res.statusCode}]: ${(res.data && (res.data.message || res.data.error)) || JSON.stringify(res.data)}`));
          }
        },
        fail: (e) => reject(new Error(`preview-url 网络异常: ${e && e.errMsg}`))
      });
    });
  }).then(({ accessKey, data }) => ({
    image_access_key: accessKey,
    preview_url: data.preview_url || data.url || '',
    full_url: data.full_url || data.preview_url || data.url || '',
    evidence_id: null,
    storage_status: data.selected_storage || 'available'
  }));
}

// complete-upload 调用 + 单次自动重试（佩楠：失败建议重试同一 access_key，不回退老上传）
function _completeUploadWithRetry(accessKey, getHeader, attempt = 1) {
  return new Promise((resolve, reject) => {
    wx.request({
      url: `${config.BASE_URL}/api/mini/logistics/images/complete-upload`,
      method: 'POST',
      header: getHeader('application/json'),
      data: { image_access_key: accessKey },
      success: (res) => {
        if (res.statusCode === 200 && res.data && res.data.ok) {
          console.log('[complete-upload] 成功:', res.data.data || res.data);
          resolve(res.data.data || {});
        } else {
          reject(new Error(`complete-upload 失败 [${res.statusCode}]: ${(res.data && (res.data.message || res.data.error)) || JSON.stringify(res.data)}`));
        }
      },
      fail: (e) => reject(new Error(`complete-upload 网络异常: ${e && e.errMsg}`))
    });
  }).catch((err) => {
    if (attempt >= 2) throw err;
    console.warn(`[complete-upload] 第 ${attempt} 次失败，500ms 后重试:`, err.message);
    return new Promise((r) => setTimeout(r, 500))
      .then(() => _completeUploadWithRetry(accessKey, getHeader, attempt + 1));
  });
}

// 批量上传（顺序，跟原代码行为一致）
function uploadPhotos({ traceEventId, filePaths, getHeader, onProgress, uploadRole }) {
  const results = [];
  return filePaths.reduce((p, path, idx) => {
    return p.then(() => {
      if (typeof onProgress === 'function') onProgress(idx + 1, filePaths.length);
      return uploadOnePhoto({ traceEventId, filePath: path, getHeader, uploadRole });
    }).then((r) => { results.push(r); });
  }, Promise.resolve()).then(() => results);
}

module.exports = {
  ensureCapability,
  uploadOnePhoto,
  uploadPhotos,
  // 调试用：强制下次 ensureCapability 重新拉
  _resetCapability: () => { _capability = null; _capabilityFetching = null; }
};
