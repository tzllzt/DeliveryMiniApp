// pages/warehouse/warehouse.js
const BASE_URL = 'http://8.166.131.218';
const DB_NAME  = 'logistics_trace_real';
const LOGIN_EMAIL    = 'feat_admin_0413@example.com';
const LOGIN_PASSWORD = 'Temp123456';

Page({
  data: {
    // 搜索
    searchWaybillNo: "",
    historyList: [],
    waybill_no: "",

    // 站点（倒序展示）
    nodes: [],
    activeNodeId: null,
    displayNode: {},

    // 当前站点装货临时照片（最多8张）
    tempStopPhotos: [],
    // 车厢照片（最多8张）
    truckPhotos: [],
    MAX_PHOTOS: 8,

    // 状态
    isSubmitting: false,
    isLoggedIn: false,
    allStopsConfirmed: false, // 所有站点是否都已确认装货
    isDeparted: false,        // 是否已确认出发
    departInfo: null,         // 出发信息 { time, location }
  },

  _sessionId: '',
  _imgCache: {},

  onLoad() {
    const historyList = wx.getStorageSync('wh_search_history') || [];
    this.setData({ historyList });
    this._loginOdoo();
  },

  // ==================== 登录 ====================
  _loginOdoo() {
    wx.request({
      url: `${BASE_URL}/web/session/authenticate`,
      method: 'POST',
      header: { 'Content-Type': 'application/json' },
      data: {
        jsonrpc: '2.0',
        params: { db: DB_NAME, login: LOGIN_EMAIL, password: LOGIN_PASSWORD }
      },
      success: (res) => {
        const cookies = res.header['Set-Cookie'] || res.header['set-cookie'] || '';
        const match = cookies.match(/session_id=([^;]+)/);
        if (match) {
          this._sessionId = match[1];
          this.setData({ isLoggedIn: true });
          console.log('[仓库端登录] 成功');
        } else if (res.data && res.data.result && res.data.result.uid) {
          this.setData({ isLoggedIn: true });
          console.log('[仓库端登录] 成功 (uid)');
        } else {
          wx.showToast({ title: '登录失败', icon: 'none' });
        }
      },
      fail: () => wx.showToast({ title: '无法连接服务器', icon: 'none' })
    });
  },

  _buildHeader(contentType) {
    const header = {};
    if (contentType) header['Content-Type'] = contentType;
    if (this._sessionId) header['Cookie'] = `session_id=${this._sessionId}`;
    return header;
  },

  // 抓一次实时 GPS，2.5 秒超时兜底；失败/超时返回空串
  _getLocationText() {
    return new Promise((resolve) => {
      let done = false;
      const finish = (text) => { if (!done) { done = true; resolve(text); } };
      setTimeout(() => finish(''), 2500);
      wx.getLocation({
        type: 'gcj02',
        isHighAccuracy: true,
        highAccuracyExpireTime: 2000,
        success: (loc) => finish(`经度:${loc.longitude.toFixed(6)} 纬度:${loc.latitude.toFixed(6)}`),
        fail: () => finish('')
      });
    });
  },

  // ==================== 图片下载（解决跨设备白图） ====================
  _downloadServerImage(url) {
    if (!url || !url.startsWith('http')) return Promise.resolve(url);
    if (this._imgCache[url]) return Promise.resolve(this._imgCache[url]);
    return new Promise(resolve => {
      wx.downloadFile({
        url,
        header: this._buildHeader(),
        success: (res) => {
          if (res.statusCode === 200 && res.tempFilePath) {
            this._imgCache[url] = res.tempFilePath;
            resolve(res.tempFilePath);
          } else {
            resolve(url);
          }
        },
        fail: () => resolve(url)
      });
    });
  },

  _resolveNodeImages() {
    const node = this.data.displayNode;
    if (!node || !Array.isArray(node.displayImages) || !node.displayImages.length) return;
    const hasServerUrl = node.displayImages.some(u => u && u.startsWith('http'));
    if (!hasServerUrl) return;

    Promise.all(node.displayImages.map(u => this._downloadServerImage(u))).then(localPaths => {
      if (this.data.activeNodeId !== node.node_id) return;
      const nodes = [...this.data.nodes];
      const idx = nodes.findIndex(n => n.node_id === node.node_id);
      if (idx === -1) return;
      nodes[idx].displayImages = localPaths;
      nodes[idx].photo = localPaths[0] || '';
      this.setData({ nodes, displayNode: nodes[idx] });
    });
  },

  // ==================== 搜索 ====================
  onInputWaybill(e) { this.setData({ searchWaybillNo: e.detail.value }); },
  clearInput() {
    this.setData({ searchWaybillNo: "" });
    this.resetToEmpty();
  },

  refreshData() {
    const waybillNo = this.data.waybill_no;
    if (!waybillNo) return wx.showToast({ title: '暂无任务可刷新', icon: 'none' });
    this.fetchStops(waybillNo);
  },

  scanCode() {
    wx.scanCode({
      success: (res) => {
        this.setData({ searchWaybillNo: res.result });
        this.onSearch();
      }
    });
  },

  // 【新增】真实获取路线数据接口
  fetchStops(waybillNo) {
    if (!this.data.isLoggedIn) {
      wx.showLoading({ title: '货运中心连接中...', mask: true });
      // 循环检查登录状态，每 500ms 检查一次，最多重试 6 次 (3秒)
      let retryCount = 0;
      const timer = setInterval(() => {
        retryCount++;
        if (this.data.isLoggedIn) {
          clearInterval(timer);
          this.fetchStops(waybillNo);
        } else if (retryCount >= 6) {
          clearInterval(timer);
          wx.hideLoading();
          wx.showToast({ title: '连接超时，请重试', icon: 'none' });
        }
      }, 500);
      return;
    }

    wx.showLoading({ title: '正在同步货单...', mask: true });
    wx.request({
      url: `${BASE_URL}/api/mini/logistics/waybills/${waybillNo}/stops`,
      method: 'GET',
      header: this._buildHeader(),
      success: (res) => {
        wx.hideLoading();
        const body = res.data;
        const statusCode = res.statusCode;
        if (body && body.ok && body.data) {
          this._pushHistory(waybillNo);
          const rawStops = body.data.stops || [];
          
          // 获取本地进度备忘录
          const cachedProgress = wx.getStorageSync(`wh_progress_${waybillNo}`) || {};
          
          // 仓库端逻辑：倒序展示 (12 -> 1)
          const reversed = [...rawStops].reverse();
          const total = reversed.length;

          // 状态映射：后端 status (COMPLETED, CURRENT) 映射到前端 UI 状态
          const processed = reversed.map((s, idx) => {
            let uiStatus = 'PENDING';
            const bStatus = String(s.status).toUpperCase();
            const nodeCache = cachedProgress[s.node_id || idx] || {};

            // 如果后端说是 COMPLETED 或者本地备忘录记为已完成
            if (bStatus === 'COMPLETED' || ['loaded', 'arrived', 'signed'].includes(s.status) || nodeCache.status === 'COMPLETED') {
              uiStatus = 'COMPLETED';
            }
            // 从后端 evidence_images 恢复已上传照片（所有人可见）
            const serverImgs = Array.isArray(s.evidence_images) ? s.evidence_images : [];
            let displayImages = serverImgs.map(img => {
              let url = img.preview_url || '';
              if (url && url.startsWith('/')) url = BASE_URL + url;
              return url || `${BASE_URL}/logistics_trace/evidence-images/${img.image_access_key}`;
            }).filter(Boolean);
            // 本地缓存兜底
            if (!displayImages.length && nodeCache.photo) displayImages = [nodeCache.photo];

            return {
              ...s,
              display_seq: total - idx,
              status: uiStatus,
              photo: displayImages[0] || '',
              displayImages: displayImages,
              photoTime: nodeCache.photoTime || '',
              evidence_images: serverImgs
            };
          });
          
          // 额外恢复出发状态
          const waybillCache = wx.getStorageSync(`wh_bill_${waybillNo}`) || {};
          if (waybillCache.isDeparted) {
             this.setData({ isDeparted: true, departInfo: waybillCache.departInfo });
          }

          // 自动激活：第一个 PENDING 的站设为 CURRENT
          let foundCurrent = false;
          for (let s of processed) {
            if (s.status === 'PENDING' && !foundCurrent) {
              s.status = 'CURRENT';
              foundCurrent = true;
            }
          }

          const allDone = processed.every(s => s.status === 'COMPLETED');
          const current = processed.find(s => s.status === 'CURRENT') || processed[processed.length - 1];

          this.setData({
            waybill_no: waybillNo,
            nodes: processed,
            activeNodeId: current.node_id,
            displayNode: current,
            allStopsConfirmed: allDone,
            truckPhotos: [],
            isDeparted: false,
            departInfo: null
          });
          this._resolveNodeImages();

        } else if (statusCode === 404) {
          wx.showToast({ title: `运单 ${waybillNo} 不存在`, icon: 'none', duration: 2500 });
        } else {
          wx.showToast({ title: (body && body.message) || `查询失败 (${statusCode || '未知'})`, icon: 'none' });
        }
      },
      fail: () => {
        wx.hideLoading();
        wx.showToast({ title: '网络请求失败', icon: 'none' });
      }
    });
  },

  onSearch() {
    const query = this.data.searchWaybillNo.trim();
    if (!query) return wx.showToast({ title: '请输入运单号', icon: 'none' });

    // 写入历史的动作挪到 fetchStops 成功回调里，避免错单号污染缓存
    this.fetchStops(query);
  },

  // 点击历史单号 → 直接触发查询（不依赖 setData 的异步回填）
  onSelectHistory(e) {
    const waybill = e.currentTarget.dataset.waybill;
    if (!waybill) return;
    this.setData({ searchWaybillNo: waybill });
    this.fetchStops(waybill);
  },

  onClearHistory() {
    wx.showModal({
      title: '提示',
      content: '确认清空历史任务吗？',
      success: (res) => {
        if (res.confirm) {
          wx.setStorageSync('wh_search_history', []);
          this.setData({ historyList: [] });
        }
      }
    });
  },

  _pushHistory(waybillNo) {
    let history = [...this.data.historyList].filter(i => i !== waybillNo);
    history.unshift(waybillNo);
    if (history.length > 5) history.pop();
    wx.setStorageSync('wh_search_history', history);
    this.setData({ historyList: history });
  },

  resetToEmpty() {
    this.setData({
      searchWaybillNo: "", waybill_no: "", nodes: [], activeNodeId: null,
      displayNode: {}, tempStopPhotos: [], truckPhotos: [], allStopsConfirmed: false, isDeparted: false, departInfo: null
    });
  },

  // ==================== 站点操作 ====================
  onSelectNode(e) {
    const id = e.currentTarget.dataset.id;
    const node = this.data.nodes.find(n => n.node_id === id);
    this.setData({ activeNodeId: id, displayNode: node, tempStopPhotos: [] });
    this._resolveNodeImages();
  },

  // 为当前站点拍照（确认装货）- 支持多张
  onTakeStopPhoto() {
    const remaining = this.data.MAX_PHOTOS - this.data.tempStopPhotos.length;
    if (remaining <= 0) return wx.showToast({ title: `最多上传${this.data.MAX_PHOTOS}张`, icon: 'none' });

    wx.chooseMedia({
      count: remaining,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      sizeType: ['compressed'],
      success: (res) => {
        const newPhotos = res.tempFiles.map(f => ({ path: f.tempFilePath }));
        const merged = [...this.data.tempStopPhotos, ...newPhotos].slice(0, this.data.MAX_PHOTOS);
        this.setData({ tempStopPhotos: merged });
      }
    });
  },

  // 删除站点临时照片
  onDeleteStopPhoto(e) {
    const idx = e.currentTarget.dataset.idx;
    const photos = [...this.data.tempStopPhotos];
    photos.splice(idx, 1);
    this.setData({ tempStopPhotos: photos });
  },

  // 预览站点临时照片
  previewTempStopPhotos(e) {
    const idx = e.currentTarget.dataset.idx;
    const urls = this.data.tempStopPhotos.map(p => p.path);
    wx.previewImage({ urls, current: urls[idx] });
  },

  // 确认当前站点装货完成 → 调用后端留痕接口
  confirmStopLoaded() {
    if (this.data.isSubmitting) return;
    if (this.data.tempStopPhotos.length === 0) return wx.showToast({ title: '请先拍照', icon: 'none' });

    // 【乐观更新】立即在本地标记完成，切换 UI
    const now = this._formatTime(new Date());
    const snapshot = {
      nodes: JSON.parse(JSON.stringify(this.data.nodes)),
      activeNodeId: this.data.activeNodeId,
      displayNode: JSON.parse(JSON.stringify(this.data.displayNode)),
      allStopsConfirmed: this.data.allStopsConfirmed,
      tempStopPhotos: [...this.data.tempStopPhotos]
    };
    const submittingNodeId = this.data.activeNodeId;
    const photoPaths = this.data.tempStopPhotos.map(p => p.path);

    const nodes = [...this.data.nodes];
    const idx = nodes.findIndex(n => n.node_id === submittingNodeId);

    if (idx !== -1) {
      nodes[idx].status = 'COMPLETED';
      nodes[idx].photoTime = now;
      nodes[idx].photo = photoPaths[0];
      nodes[idx].displayImages = [...photoPaths];
      this.setData({ nodes, tempStopPhotos: [] });
      this._switchToNextOrFinish(idx, nodes);
    }

    this.setData({ isSubmitting: true });
    this._startUploadChain(submittingNodeId, photoPaths, (success) => {
       if (!success) {
         this.setData({
           nodes: snapshot.nodes,
           activeNodeId: snapshot.activeNodeId,
           displayNode: snapshot.displayNode,
           allStopsConfirmed: snapshot.allStopsConfirmed,
           tempStopPhotos: snapshot.tempStopPhotos
         });
         wx.showToast({ title: '同步失败，请重试', icon: 'none' });
       } else {
         this._syncStopCache(submittingNodeId, 'COMPLETED', now);
       }
       this.setData({ isSubmitting: false });
    });
  },

  // 【新增】仓库站点进度缓存
  _syncStopCache(nodeId, status, photoTime) {
    const waybillNo = this.data.waybill_no;
    if (!waybillNo) return;
    const key = `wh_progress_${waybillNo}`;
    const cache = wx.getStorageSync(key) || {};
    cache[nodeId] = { status, photoTime };
    wx.setStorageSync(key, cache);
  },

  // 抽离逻辑：切换到下一站或完成站位
  _switchToNextOrFinish(idx, nodes) {
    if (idx + 1 < nodes.length) {
      nodes[idx + 1].status = 'CURRENT';
      this.setData({
        nodes,
        activeNodeId: nodes[idx + 1].node_id,
        displayNode: nodes[idx + 1]
      });
    } else {
      this.setData({ nodes, allStopsConfirmed: true });
    }
  },

  // 内部辅助：启动上传链（支持多张照片）
  _startUploadChain(nodeId, photoPaths, callback) {
    // 兼容旧的单张字符串调用
    if (typeof photoPaths === 'string') photoPaths = [photoPaths];
    const storeName = this.data.displayNode.store_name || '';
    this._getLocationText().then((gps) => {
    const locationText = gps ? `${gps} | 装货:${storeName}` : `仓库装货: ${storeName}`;
    wx.request({
      url: `${BASE_URL}/api/mini/logistics/traces`,
      method: 'POST',
      header: this._buildHeader('application/json'),
      data: {
        biz_type: 'waybill',
        waybill_no: this.data.waybill_no,
        trace_type: 'load',
        route_sequence: nodeId,
        location_text: locationText
      },
      success: (res1) => {
        const b1 = res1.data;
        if (!b1 || !b1.ok) return callback(false);

        wx.request({
          url: `${BASE_URL}/api/mini/logistics/evidences`,
          method: 'POST',
          header: this._buildHeader('application/json'),
          data: { trace_id: b1.data.trace_event_id, evidence_type: 'image' },
          success: (res2) => {
            const b2 = res2.data;
            if (!b2 || !b2.ok) return callback(false);

            this._uploadStopPhotosSequential(b2.data.evidence_id, photoPaths, 0, callback);
          },
          fail: () => callback(false)
        });
      },
      fail: () => callback(false)
    });
    });
  },

  // 逐张上传站点装货照片
  _uploadStopPhotosSequential(evidenceId, photoPaths, index, callback) {
    if (index >= photoPaths.length) { wx.hideLoading(); return callback(true); }

    wx.showLoading({ title: `上传照片 (${index + 1}/${photoPaths.length})`, mask: true });
    wx.uploadFile({
      url: `${BASE_URL}/api/mini/logistics/evidences/${evidenceId}/images`,
      filePath: photoPaths[index],
      name: 'file',
      header: this._buildHeader(),
      success: (res) => {
        let body; try { body = JSON.parse(res.data); } catch(e) { body = null; }
        if (body && body.ok) {
          console.log(`[仓库端] 站点照片 ${index + 1}/${photoPaths.length} 上传成功`);
          this._uploadStopPhotosSequential(evidenceId, photoPaths, index + 1, callback);
        } else {
          wx.hideLoading();
          callback(false);
        }
      },
      fail: () => { wx.hideLoading(); callback(false); }
    });
  },

  _unlockNextStop() {
    const nodes = [...this.data.nodes];
    const idx = nodes.findIndex(n => n.node_id === this.data.activeNodeId);
    if (idx !== -1) {
      nodes[idx].status = 'COMPLETED';

      if (idx + 1 < nodes.length) {
        nodes[idx + 1].status = 'CURRENT';
        this.setData({
          nodes,
          activeNodeId: nodes[idx + 1].node_id,
          displayNode: nodes[idx + 1]
        });
      } else {
        // 所有站点装货完毕
        this.setData({ nodes, allStopsConfirmed: true, displayNode: nodes[idx] });
        wx.showToast({ title: '全部装货完成！', icon: 'success', duration: 2000 });
      }
    }
  },

  // ==================== 车厢照片（最多8张） ====================
  onAddTruckPhoto() {
    const remaining = this.data.MAX_PHOTOS - this.data.truckPhotos.length;
    if (remaining <= 0) return wx.showToast({ title: '最多上传8张', icon: 'none' });

    wx.chooseMedia({
      count: remaining,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      sizeType: ['compressed'],
      success: (res) => {
        const now = this._formatTime(new Date());
        const newPhotos = res.tempFiles.map(f => ({
          path: f.tempFilePath,
          time: now,
          uploaded: false
        }));
        this.setData({
          truckPhotos: [...this.data.truckPhotos, ...newPhotos].slice(0, this.data.MAX_PHOTOS)
        });
      }
    });
  },

  // 重新上传：清除已完成站点的旧证据，回退到待拍照状态
  onReuploadStopPhoto() {
    const node = this.data.nodes.find(n => n.node_id === this.data.activeNodeId);
    if (!node) return;
    wx.showModal({
      title: '确认重新上传',
      content: `将删除 [${node.store_name}] 的旧装货照片并重新拍照，是否继续？`,
      confirmText: '确认重拍',
      confirmColor: '#ff6a00',
      success: (res) => {
        if (!res.confirm) return;
        this.setData({ isSubmitting: true });
        wx.showLoading({ title: '清除旧记录...', mask: true });

        wx.request({
          url: `${BASE_URL}/api/mini/logistics/waybills/${this.data.waybill_no}/stops/${node.stop_seq}/evidences`,
          method: 'DELETE',
          header: this._buildHeader('application/json'),
          success: (delRes) => {
            wx.hideLoading();
            console.log('[仓库重传] 旧证据清除:', delRes.data);

            const nodes = [...this.data.nodes];
            const idx = nodes.findIndex(n => n.node_id === this.data.activeNodeId);
            if (idx !== -1) {
              nodes[idx].status = 'CURRENT';
              nodes[idx].photo = '';
              nodes[idx].displayImages = [];
              nodes[idx].photoTime = '';
              this.setData({
                nodes,
                displayNode: nodes[idx],
                tempStopPhotos: [],
                isSubmitting: false
              });
              this._syncStopCache(node.node_id, 'CURRENT', '');
            }
            wx.showToast({ title: '请重新拍照上传', icon: 'none' });
          },
          fail: () => {
            wx.hideLoading();
            this.setData({ isSubmitting: false });
            wx.showToast({ title: '清除失败，请重试', icon: 'none' });
          }
        });
      }
    });
  },

  onPreviewStopPhoto() {
    const node = this.data.displayNode;
    if (!node) return;
    const urls = (Array.isArray(node.displayImages) && node.displayImages.length)
      ? node.displayImages : (node.photo ? [node.photo] : []);
    if (urls.length) wx.previewImage({ urls });
  },

  // 已完成站点多图预览（从特定 index 打开）
  onPreviewCompletedPhoto(e) {
    const idx = Number(e.currentTarget.dataset.idx || 0);
    const node = this.data.displayNode;
    if (!node) return;
    const urls = (node.displayImages || []).slice();
    if (urls.length) wx.previewImage({ urls, current: urls[idx] });
  },

  onPreviewTruckPhoto(e) {
    const idx = e.currentTarget.dataset.idx;
    const urls = this.data.truckPhotos.map(p => p.path);
    wx.previewImage({ urls, current: urls[idx] });
  },

  onDeleteTruckPhoto(e) {
    const idx = e.currentTarget.dataset.idx;
    const photos = [...this.data.truckPhotos];
    photos.splice(idx, 1);
    this.setData({ truckPhotos: photos });
  },

  // ==================== 确认出发 ====================
  confirmDepart() {
    if (this.data.isSubmitting) return;
    if (this.data.truckPhotos.length === 0) {
      return wx.showToast({ title: '请先拍摄车厢照片', icon: 'none' });
    }

    // 【乐观更新】界面立即切换
    const now = this._formatTime(new Date());
    const oldIsDeparted = this.data.isDeparted;
    const oldDepartInfo = this.data.departInfo;
    
    // 临时标记为已出发 (不带具体定位，待异步补全)
    this.setData({
      isDeparted: true,
      departInfo: { time: now, location: '正在校准定位...' }
    });

    this.setData({ isSubmitting: true });
    
    // 后台获取 GPS 并同步
    wx.getLocation({
      type: 'gcj02',
      isHighAccuracy: true,
      highAccuracyExpireTime: 3500,
      success: (loc) => {
        const locationText = `经度:${loc.longitude.toFixed(6)} 纬度:${loc.latitude.toFixed(6)}`;
        
        wx.request({
          url: `${BASE_URL}/api/mini/logistics/traces`,
          method: 'POST',
          header: this._buildHeader('application/json'),
          data: {
            biz_type: 'waybill',
            waybill_no: this.data.waybill_no,
            // 车辆离仓用 'leave'，和司机端出发语义保持一致；
            // 站点装货在 _startUploadChain 里用 'load'，两者区分
            trace_type: 'leave',
            location_text: locationText
          },
          success: (res1) => {
            const b1 = res1.data;
            if (!b1 || !b1.ok) { this._departFail(oldIsDeparted, oldDepartInfo); return; }

            wx.request({
              url: `${BASE_URL}/api/mini/logistics/evidences`,
              method: 'POST',
              header: this._buildHeader('application/json'),
              data: { trace_id: b1.data.trace_event_id, evidence_type: 'image' },
              success: (res2) => {
                const b2 = res2.data;
                if (!b2 || !b2.ok) { this._departFail(oldIsDeparted, oldDepartInfo); return; }

                this._uploadTruckPhotosSequentially(b2.data.evidence_id, 0, () => {
                  this.setData({
                    isSubmitting: false,
                    departInfo: { time: now, location: locationText }
                  });
                  this._syncDepartCache(true, { time: now, location: locationText });
                  console.log('[持久化] 仓库出发同步成功');
                });
              },
              fail: () => this._departFail(oldIsDeparted, oldDepartInfo)
            });
          },
          fail: () => this._departFail(oldIsDeparted, oldDepartInfo)
        });
      },
      fail: (err) => {
        console.error('[仓库端] 定位失败，仅记录时间:', err);
        this.setData({ isSubmitting: false });
        // 允许出发并记录缓存
        this._syncDepartCache(true, { time: this._formatTime(new Date()), location: '定位失败' });
      }
    });
  },

  // 【新增】仓库出发状态缓存
  _syncDepartCache(isDeparted, departInfo) {
    const waybillNo = this.data.waybill_no;
    if (!waybillNo) return;
    wx.setStorageSync(`wh_bill_${waybillNo}`, { isDeparted, departInfo });
  },

  _departFail(oldState, oldInfo) {
    this.setData({
      isSubmitting: false,
      isDeparted: oldState,
      departInfo: oldInfo
    });
    wx.showToast({ title: '出发同步失败，请重试', icon: 'none' });
  },

  // 逐张上传车厢照片（递归方式避免并发问题）
  _uploadTruckPhotosSequentially(evidenceId, index, onComplete) {
    if (index >= this.data.truckPhotos.length) {
      onComplete();
      return;
    }

    const photo = this.data.truckPhotos[index];
    wx.uploadFile({
      url: `${BASE_URL}/api/mini/logistics/evidences/${evidenceId}/images`,
      filePath: photo.path,
      name: 'file',
      header: this._buildHeader(),
      success: (res) => {
        let body; try { body = JSON.parse(res.data); } catch(e) { body = null; }
        if (body && body.ok) {
          console.log(`[仓库端] 车厢照片 ${index + 1}/${this.data.truckPhotos.length} 上传成功`);
          // 标记为已上传
          const photos = [...this.data.truckPhotos];
          photos[index].uploaded = true;
          this.setData({ truckPhotos: photos });
        }
        // 继续下一张
        this._uploadTruckPhotosSequentially(evidenceId, index + 1, onComplete);
      },
      fail: () => {
        console.error(`[仓库端] 车厢照片 ${index + 1} 上传失败，跳过`);
        this._uploadTruckPhotosSequentially(evidenceId, index + 1, onComplete);
      }
    });
  },

  // ==================== 工具函数 ====================
  _fail(msg) {
    wx.hideLoading();
    wx.showToast({ title: msg || '操作失败', icon: 'none' });
    this.setData({ isSubmitting: false });
  },

  _formatTime(date) {
    const pad = n => n.toString().padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth()+1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }
});
