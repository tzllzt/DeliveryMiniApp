// pages/warehouse/warehouse.js
const { BASE_URL, DB_NAME, LOGIN_EMAIL, LOGIN_PASSWORD } = require('../../utils/config');
const { uploadPhotos, uploadOnePhoto, ensureCapability, _resetCapability } = require('../../utils/imageUploader');

Page({
  data: {
    // 搜索
    searchWaybillNo: "",
    historyList: [],
    waybill_no: "",
    routeCacheKey: "",
    billCacheKey: "",
    isBatchRoute: false,

    // 批次相关
    showBatchSheet: false,
    batchList: [],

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
  _routeReqId: 0,

  _buildProgressCacheKey(routeKey) {
    return `wh_progress_${routeKey}`;
  },

  _buildBillCacheKey(routeKey) {
    return `wh_bill_${routeKey}`;
  },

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
        if (match || (res.data && res.data.result && res.data.result.uid)) {
          _resetCapability();
          ensureCapability(this._buildHeader.bind(this)).then(c => console.log('[capability] 登录后重拉:', c));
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

  _callKw(model, method, args = [], kwargs = {}) {
    return new Promise((resolve, reject) => {
      wx.request({
        url: `${BASE_URL}/web/dataset/call_kw/${model}/${method}`,
        method: 'POST',
        header: this._buildHeader('application/json'),
        data: {
          jsonrpc: '2.0',
          method: 'call',
          params: { model, method, args, kwargs }
        },
        success: (res) => {
          const body = res.data;
          if (body && body.result !== undefined) return resolve(body.result);
          reject(body && body.error ? body.error : body);
        },
        fail: reject
      });
    });
  },

  _currentBizWaybillNo(nodeOverride) {
    const node = nodeOverride || this.data.displayNode || {};
    // 逻辑：1. 节点单号 > 2. 当前加载的主单号 > 3. 搜索框里的单号
    return node.waybill_no || this.data.waybill_no || this.data.searchWaybillNo || '';
  },

  _fetchStopsByWaybill(waybillNo) {
    return new Promise((resolve, reject) => {
      wx.request({
        url: `${BASE_URL}/api/mini/logistics/waybills/${waybillNo}/stops`,
        method: 'GET',
        header: this._buildHeader(),
        timeout: 10000,
        success: (res) => {
          const body = res.data;
          if (body && body.ok && body.data) return resolve(body.data);
          reject({ statusCode: res.statusCode, body });
        },
        fail: reject
      });
    });
  },

  _tryFetchBatchRoute(batchNo) {
    return this._callKw(
      'logistics.dispatch.waybill',
      'search_read',
      [[['batch_id.name', '=', batchNo]]],
      { fields: ['id', 'name', 'waybill_no', 'route_seq', 'store_name'], order: 'route_seq asc, id asc' }
    ).then((rows) => {
      const waybills = Array.isArray(rows) ? rows.filter(r => (r.waybill_no || r.name)) : [];
      if (!waybills.length) throw new Error('batch_not_found');

      return Promise.all(
        waybills.map((w) => {
          const bizWaybillNo = w.waybill_no || w.name;
          return this._fetchStopsByWaybill(bizWaybillNo).then((data) => ({
            meta: w,
            data
          }));
        })
      ).then((items) => {
        const mergedStops = [];
        items.forEach(({ meta, data }) => {
          const bizWaybillNo = meta.waybill_no || meta.name;
          (data.stops || []).forEach((stop, idx) => {
            mergedStops.push({
              ...stop,
              waybill_no: bizWaybillNo,
              batch_no: batchNo,
              node_id: `${bizWaybillNo}_${stop.stop_seq || idx + 1}`
            });
          });
        });

        return {
          waybill_no: batchNo,
          batch_no: batchNo,
          is_batch_route: true,
          route_cache_key: `batch_${batchNo}_${waybills.map(w => w.id).join('_')}`,
          stops: mergedStops
        };
      });
    });
  },

  _hasBatchMatch(batchNo) {
    return this._callKw(
      'logistics.dispatch.waybill',
      'search_count',
      [[['batch_id.name', '=', batchNo]]]
    ).then((count) => Number(count || 0) > 0).catch(() => false);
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
    // 非 HTTP 路径（如本地临时文件）跳过, 后续由 server URL 兜底
    if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) return Promise.resolve(url);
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
            resolve(url); // 下载失败, 保留原始 URL 让 image 组件直连
          }
        },
        fail: () => resolve(url)
      });
    });
  },

  _resolveNodeImages() {
    const node = this.data.displayNode;
    // 用 _serverUrls(原始服务端URL)重新下载, 不依赖可能已过期的本地临时文件
    const urls = (Array.isArray(node._serverUrls) && node._serverUrls.length)
      ? node._serverUrls
      : (Array.isArray(node.displayImages) ? node.displayImages.filter(u => u && (u.startsWith('http://') || u.startsWith('https://'))) : []);
    if (!urls.length) return;

    Promise.all(urls.map(u => this._downloadServerImage(u))).then(localPaths => {
      if (this.data.activeNodeId !== node.node_id) return;
      const nodes = [...this.data.nodes];
      const idx = nodes.findIndex(n => n.node_id === node.node_id);
      if (idx === -1) return;
      // 保持_serverUrls不变, displayImages刷新为刚下载的临时文件
      nodes[idx].displayImages = localPaths.filter(Boolean);
      nodes[idx].photo = nodes[idx].displayImages[0] || '';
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

  _applyRouteData(searchNo, routeData) {
    this._pushHistory(searchNo);
    const rawStops = routeData.stops || [];
    const isBatchRoute = !!routeData.is_batch_route;
    const routeKey = routeData.route_cache_key || searchNo;
    const progressCacheKey = this._buildProgressCacheKey(routeKey);
    const billCacheKey = this._buildBillCacheKey(routeKey);
    const cachedProgress = wx.getStorageSync(progressCacheKey) || {};
    const reversed = [...rawStops].reverse();
    const total = reversed.length;
    const processed = reversed.map((s, idx) => {
      // 【关键修复】极大量 Bug 源于 s.node_id 是 undefined，导致到处查索引 0
      const definitiveNodeId = (s.node_id || (s.id ? String(s.id) : null) || `${routeKey}_idx_${idx}`) + '_warehouse';
      s.node_id = definitiveNodeId;

      let uiStatus = 'PENDING';
      const bStatus = String(s.status).toUpperCase();
      const nodeCache = cachedProgress[definitiveNodeId] || {};
      const allServerImgs = Array.isArray(s.evidence_images) ? s.evidence_images : [];
      const warehouseImgs = allServerImgs.filter(img => {
        if (img.trace_type) return img.trace_type === 'load';
        return img.upload_role !== 'driver';
      });

      // 完全恢复对 Odoo 原生 status 字段的支持（之前被误删掉，导致没图永远无法变成 COMPLETED）
      if (
        bStatus === 'COMPLETED' || 
        ['loaded'].includes(s.status) || 
        warehouseImgs.length > 0 || 
        nodeCache.status === 'COMPLETED'
      ) {
        uiStatus = 'COMPLETED';
      }
      // 始终走 BASE_URL 域名, 避免 OSS 直链在真机被拦截
      let displayImages = warehouseImgs.map(img => {
        return img.image_access_key ? `${BASE_URL}/logistics_trace/evidence-images/${img.image_access_key}` : '';
      }).filter(Boolean);
      return {
        ...s,
        display_seq: total - idx,
        status: uiStatus,
        photo: displayImages[0] || '',
        displayImages,
        _serverUrls: displayImages.slice(), // 存原始服务端URL, 切换节点时重新下载
        photoTime: nodeCache.photoTime || '',
        evidence_images: allServerImgs,
        warehouse_images: warehouseImgs
      };
    });

    const waybillCache = isBatchRoute ? {} : (wx.getStorageSync(billCacheKey) || {});
    if (waybillCache.isDeparted) {
      this.setData({ isDeparted: true, departInfo: waybillCache.departInfo });
    }
    let foundCurrent = false;
    for (let s of processed) {
      if (s.status === 'PENDING' && !foundCurrent) {
        s.status = 'CURRENT';
        foundCurrent = true;
      }
    }

    if (!processed.length) {
      wx.showToast({ title: '无有效站点结构', icon: 'none' });
      return;
    }

    const allDone = processed.every(s => s.status === 'COMPLETED');
    const current = processed.find(s => s.status === 'CURRENT') || processed[processed.length - 1];
    this.setData({
      waybill_no: searchNo,
      routeCacheKey: routeKey,
      billCacheKey,
      isBatchRoute,
      nodes: processed,
      activeNodeId: current ? current.node_id : null,
      displayNode: current || {},
      allStopsConfirmed: allDone,
      truckPhotos: [],
      isDeparted: !!waybillCache.isDeparted,
      departInfo: waybillCache.departInfo || null
    });
    this._resolveNodeImages();
  },

  // 【新增】真实获取路线数据接口
  fetchStops(waybillNo) {
    const reqId = ++this._routeReqId;
    if (!this.data.isLoggedIn) {
      wx.showLoading({ title: '货运中心连接中...', mask: true });
      // 循环检查登录状态，每 500ms 检查一次，最多重试 6 次 (3秒)
      let retryCount = 0;
      const timer = setInterval(() => {
        retryCount++;
        if (this.data.isLoggedIn) {
          clearInterval(timer);
          if (reqId !== this._routeReqId) return;
          this.fetchStops(waybillNo);
        } else if (retryCount >= 6) {
          clearInterval(timer);
          if (reqId !== this._routeReqId) return;
          wx.hideLoading();
          wx.showToast({ title: '连接超时，请重试', icon: 'none' });
        }
      }, 500);
      return;
    }

    wx.showLoading({ title: '正在同步货单...', mask: true });
    wx.request({
      url: `${BASE_URL}/api/mini/logistics/waybills/${waybillNo}/stops?_t=${Date.now()}`,
      method: 'GET',
      header: this._buildHeader(),
      success: (res) => {
        if (reqId !== this._routeReqId) return;
        wx.hideLoading();
        const body = res.data;
        const statusCode = res.statusCode;
        if (body && body.ok && body.data) {
          this._pushHistory(waybillNo);
          const rawStops = body.data.stops || [];

          // 获取本地进度备忘录
          const routeKey = waybillNo;
          const progressCacheKey = this._buildProgressCacheKey(routeKey);
          const billCacheKey = this._buildBillCacheKey(routeKey);
          const cachedProgress = wx.getStorageSync(progressCacheKey) || {};
          
          // 仓库端逻辑：倒序展示 (12 -> 1)
          const reversed = [...rawStops].reverse();
          const total = reversed.length;

          // 状态映射：后端 status (COMPLETED, CURRENT) 映射到前端 UI 状态
          const processed = reversed.map((s, idx) => {
            let uiStatus = 'PENDING';
            const bStatus = String(s.status).toUpperCase();
            const definitiveNodeId = (s.node_id || idx) + '_warehouse';
            const nodeCache = cachedProgress[definitiveNodeId] || {};

            // 如果后端说是 COMPLETED 或者本地备忘录记为已完成
            const allServerImgs = Array.isArray(s.evidence_images) ? s.evidence_images : [];
            const warehouseImgs = allServerImgs.filter(img => {
              if (img.trace_type) return img.trace_type === 'load';
              return img.upload_role !== 'driver';
            });

            if (bStatus === 'COMPLETED' || warehouseImgs.length > 0 || nodeCache.status === 'COMPLETED') {
              uiStatus = 'COMPLETED';
            }
            // 始终走 BASE_URL 域名, 避免 OSS 直链在真机被拦截
            let displayImages = warehouseImgs.map(img => {
              return img.image_access_key ? `${BASE_URL}/logistics_trace/evidence-images/${img.image_access_key}` : '';
            }).filter(Boolean);

            return {
              ...s,
              display_seq: total - idx,
              status: uiStatus,
              photo: displayImages[0] || '',
              displayImages: displayImages,
              _serverUrls: displayImages.slice(),
              photoTime: nodeCache.photoTime || '',
              evidence_images: allServerImgs,
              warehouse_images: warehouseImgs
            };
          });
          
          // 额外恢复出发状态
          const waybillCache = wx.getStorageSync(billCacheKey) || {};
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

          // 预防空数组导致崩溃
          if (processed.length === 0) {
            wx.showToast({ title: '无有效站点结构', icon: 'none' });
            return;
          }

          const allDone = processed.every(s => s.status === 'COMPLETED');
          const current = processed.find(s => s.status === 'CURRENT') || processed[processed.length - 1];

          this.setData({
            waybill_no: waybillNo,
            routeCacheKey: routeKey,
            billCacheKey,
            isBatchRoute: false,
            nodes: processed,
            activeNodeId: current ? current.node_id : null,
            displayNode: current || {},
            allStopsConfirmed: allDone,
            truckPhotos: [],
            isDeparted: !!waybillCache.isDeparted,
            departInfo: waybillCache.departInfo || null
          });
          this._resolveNodeImages();

        } else if (statusCode === 404) {
          this._tryFetchBatchRoute(waybillNo).then((batchData) => {
            if (reqId !== this._routeReqId) return;
            this._applyRouteData(waybillNo, batchData);
          }).catch(() => {
            if (reqId !== this._routeReqId) return;
            this._handleNewWaybill(waybillNo);
          });
          return;
          // 后端 /stops 接口在 trace_event 表为空时会 404。
          // 仓库端本就是首个触达新运单的角色，此处按"新装车任务"放行，
          // 首次 POST /traces 会把该运单种入 trace_event，后续查询即可命中。
          // 待后端补 waybill_stops 主数据表后此兜底可删。
          this._handleNewWaybill(waybillNo);
        } else {
          wx.showToast({ title: (body && body.message) || `查询失败 (${statusCode || '未知'})`, icon: 'none' });
        }
      },
      fail: () => {
        if (reqId !== this._routeReqId) return;
        wx.hideLoading();
        wx.showToast({ title: '网络请求失败', icon: 'none' });
      }
    });
  },
  onSearch() {
    const query = this.data.searchWaybillNo.trim();
    if (!query) return wx.showToast({ title: '请输入批次号/运单号', icon: 'none' });

    // 写入历史的动作挪到 fetchStops 成功回调里，避免错单号污染缓存
    this.fetchStops(query);
  },

  // 新装车任务兜底：当 /stops 因 trace_event 为空返回 404 时调用，
  // 弹框询问后合成一个占位站点，允许用户开启装车流程。
  _handleNewWaybill(waybillNo) {
    wx.showModal({
      title: '新装车任务',
      content: `运单 ${waybillNo} 尚无装车记录，是否作为新任务开始？`,
      confirmText: '开始装车',
      cancelText: '取消',
      success: (res) => {
        if (!res.confirm) return;
        this._pushHistory(waybillNo);
        const placeholderStop = {
          node_id: 1,
          stop_seq: 1,
          display_seq: 1,
          store_name: `装车起点 · ${waybillNo}`,
          address: '仓库待确认',
          status: 'CURRENT',
          photo: '',
          displayImages: [],
          evidence_images: [],
          photoTime: '',
          lat: null,
          lng: null,
          contact_name: '',
          contact_phone: '',
          contact_list: []
        };
        this.setData({
          waybill_no: waybillNo,
          routeCacheKey: waybillNo,
          billCacheKey: this._buildBillCacheKey(waybillNo),
          isBatchRoute: false,
          nodes: [placeholderStop],
          activeNodeId: 1,
          displayNode: placeholderStop,
          allStopsConfirmed: false,
          truckPhotos: [],
          isDeparted: false,
          departInfo: null
        });
      }
    });
  },

  // 点击历史单号 → 直接触发查询分发（支持批次与查单）
  onSelectHistory(e) {
    const waybill = e.currentTarget.dataset.waybill;
    if (!waybill) return;
    this.setData({ searchWaybillNo: waybill }, () => {
      this.onSearch();
    });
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
      searchWaybillNo: "", waybill_no: "", routeCacheKey: "", billCacheKey: "", isBatchRoute: false, nodes: [], activeNodeId: null,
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
      sizeType: ['original'],
      success: async (res) => {
        wx.showLoading({ title: '压缩照片中...', mask: true });
        const newPhotos = [];
        for (let f of res.tempFiles) {
          try {
            // 平衡压缩：调整到 80% 质量，确保货品外观和单据文字清晰
            const compressedRes = await new Promise((resolve, reject) => {
              wx.compressImage({
                src: f.tempFilePath,
                quality: 95,
                success: (r) => resolve(r),
                fail: () => resolve({ tempFilePath: f.tempFilePath }) // 失败兜底用原图
              });
            });
            newPhotos.push({ path: compressedRes.tempFilePath });
          } catch (error) {
            newPhotos.push({ path: f.tempFilePath });
          }
        }
        wx.hideLoading();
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
    this.setData({ isSubmitting: true });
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
    this._startUploadChain(submittingNodeId, photoPaths, (success, errMsg) => {
       if (!success) {
         this.setData({
           nodes: snapshot.nodes,
           activeNodeId: snapshot.activeNodeId,
           displayNode: snapshot.displayNode,
           allStopsConfirmed: snapshot.allStopsConfirmed,
           tempStopPhotos: snapshot.tempStopPhotos
         });
         console.error('[仓库端上传链失败]', errMsg);
         wx.showModal({
           title: '同步失败',
           content: errMsg || '未知错误，请重试',
           showCancel: false,
           confirmText: '知道了'
         });
       } else {
         this._syncStopCache(submittingNodeId, 'COMPLETED', now);
       }
       this.setData({ isSubmitting: false });
    });
  },

  // 【新增】仓库站点进度缓存
  _syncStopCache(nodeId, status, photoTime) {
    const routeKey = this.data.routeCacheKey || this.data.waybill_no;
    if (!routeKey) return;
    const key = this._buildProgressCacheKey(routeKey);
    const cache = wx.getStorageSync(key) || {};
    cache[nodeId + '_warehouse'] = { status, photoTime };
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
    const currentNode = this.data.nodes.find(n => n.node_id === nodeId) || this.data.displayNode || {};
    const storeName = currentNode.store_name || '';
    const bizWaybillNo = this._currentBizWaybillNo(currentNode);
    this._getLocationText().then((gps) => {
    const locationText = gps ? `${gps} | 装货:${storeName}` : `仓库装货: ${storeName}`;
    const traceBody = {
      biz_type: 'waybill',
      waybill_no: bizWaybillNo,
      trace_type: 'load',
      route_sequence: currentNode.stop_seq || 1,
      location_text: locationText
    };
    console.log('[Step1 POST /traces] req:', traceBody);
    wx.request({
      url: `${BASE_URL}/api/mini/logistics/traces`,
      method: 'POST',
      header: this._buildHeader('application/json'),
      // 显式字符串化，绕过 wx.request 在 application/json 下的自动序列化差异
      // （经验证：传对象时后端 httprequest.get_json() 读不到 body，400 报缺字段）
      data: JSON.stringify(traceBody),
      success: (res1) => {
        console.log('[Step1 POST /traces] resp:', res1.statusCode, res1.data);
        const b1 = res1.data;
        if (!b1 || !b1.ok) {
          const msg = `Step1 /traces 失败 [${res1.statusCode}] ${(b1 && (b1.message || b1.error)) || JSON.stringify(b1).slice(0, 120)}`;
          return callback(false, msg);
        }

        // 重构后：每张照片独立 evidence，通过 utils/imageUploader 走 capability-driven 上传
        uploadPhotos({
          traceEventId: b1.data.trace_event_id,
          filePaths: photoPaths,
          getHeader: this._buildHeader.bind(this),
          onProgress: (i, n) => wx.showLoading({ title: `上传照片 (${i}/${n})`, mask: true }),
          uploadRole: 'warehouse'
        }).then(() => {
          wx.hideLoading();
          callback(true);
        }).catch((err) => {
          wx.hideLoading();
          callback(false, (err && err.message) || '上传失败');
        });
      },
      fail: (e) => callback(false, `Step1 /traces 网络失败: ${e && e.errMsg}`)
    });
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
      sizeType: ['original'],
      success: async (res) => {
        wx.showLoading({ title: '压缩车厢照...', mask: true });
        const now = this._formatTime(new Date());
        const newPhotos = [];
        
        for (let f of res.tempFiles) {
          try {
            const compressedRes = await new Promise((resolve, reject) => {
              wx.compressImage({
                src: f.tempFilePath,
                quality: 95,
                success: (r) => resolve(r),
                fail: () => resolve({ tempFilePath: f.tempFilePath })
              });
            });
            newPhotos.push({ path: compressedRes.tempFilePath, time: now, uploaded: false });
          } catch (error) {
            newPhotos.push({ path: f.tempFilePath, time: now, uploaded: false });
          }
        }
        wx.hideLoading();
        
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
          url: `${BASE_URL}/api/mini/logistics/waybills/${this._currentBizWaybillNo(node)}/stops/${node.stop_seq}/evidences`,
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
    this._previewWithDownload(this.data.displayNode);
  },

  // 已完成站点多图预览（从特定 index 打开）
  onPreviewCompletedPhoto(e) {
    const idx = Number(e.currentTarget.dataset.idx || 0);
    this._previewWithDownload(this.data.displayNode, idx);
  },

  // 统一预览: 先下载到本地再传给 wx.previewImage, 避免服务器URL直传导致转圈
  _previewWithDownload(node, startIdx) {
    if (!node) return;
    const srcUrls = (Array.isArray(node._serverUrls) && node._serverUrls.length)
      ? node._serverUrls
      : (Array.isArray(node.displayImages) ? node.displayImages.filter(u => u && (u.startsWith('http://') || u.startsWith('https://'))) : []);
    const currentUrls = (node.displayImages || []).slice();
    if (!srcUrls.length && !currentUrls.length) return;
    // 优先用已下载本地路径, 否则先下载再预览
    const hasHttp = currentUrls.some(u => u && (u.startsWith('http://') || u.startsWith('https://')));
    if (!hasHttp) {
      const idx = startIdx !== undefined ? startIdx : 0;
      wx.previewImage({ urls: currentUrls, current: currentUrls[idx] || currentUrls[0] });
      return;
    }
    wx.showLoading({ title: '加载中...', mask: true });
    const urlsToDownload = srcUrls.length ? srcUrls : currentUrls.filter(u => u && (u.startsWith('http://') || u.startsWith('https://')));
    Promise.all(urlsToDownload.map(u => this._downloadServerImage(u))).then(paths => {
      wx.hideLoading();
      const valid = paths.filter(Boolean);
      if (!valid.length) {
        wx.showToast({ title: '图片加载失败', icon: 'none' });
        return;
      }
      const idx = startIdx !== undefined ? startIdx : 0;
      wx.previewImage({ urls: valid, current: valid[Math.min(idx, valid.length - 1)] });
    }).catch(() => {
      wx.hideLoading();
      wx.showToast({ title: '加载失败, 请重试', icon: 'none' });
    });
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
    const bizWaybillNo = this._currentBizWaybillNo();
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
        const batchNo = (bizWaybillNo && bizWaybillNo.startsWith('LC')) ? bizWaybillNo : (this.data.isBatchRoute ? this.data.waybill_no : '');

        wx.request({
          url: `${BASE_URL}/api/mini/logistics/traces`,
          method: 'POST',
          header: this._buildHeader('application/json'),
          data: JSON.stringify({
            biz_type: 'waybill',
            waybill_no: bizWaybillNo,
            batch_no: batchNo || null,
            trace_type: 'leave',
            location_text: locationText
          }),
          success: (res1) => {
            const b1 = res1.data;
            if (!b1 || !b1.ok) { this._departFail(oldIsDeparted, oldDepartInfo); return; }

            wx.request({
              url: `${BASE_URL}/api/mini/logistics/evidences`,
              method: 'POST',
              header: this._buildHeader('application/json'),
              data: JSON.stringify({ trace_id: b1.data.trace_event_id, evidence_type: 'image' }),
              success: (res2) => {
                const b2 = res2.data;
                if (!b2 || !b2.ok) { this._departFail(oldIsDeparted, oldDepartInfo); return; }

                // 【关键修复】逐张上传车厢照片，每张都必须新建一个 evidence，否则会互相覆盖
                this._uploadTruckPhotosWithEvidence(b1.data.trace_event_id, 0, () => {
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
    const routeKey = this.data.routeCacheKey || this.data.waybill_no;
    if (!routeKey) return;
    wx.setStorageSync(this._buildBillCacheKey(routeKey), { isDeparted, departInfo });
  },

  _departFail(oldState, oldInfo) {
    this.setData({
      isSubmitting: false,
      isDeparted: oldState,
      departInfo: oldInfo
    });
    wx.showToast({ title: '出发同步失败，请重试', icon: 'none' });
  },

  // 逐张上传车厢照片（每张独立 evidence）
  // 重构后：通过 utils/imageUploader 上传，单张失败不阻塞后续（保留原行为：报错也跳过）
  _uploadTruckPhotosWithEvidence(traceId, index, onComplete) {
    if (index >= this.data.truckPhotos.length) {
      wx.hideLoading();
      return onComplete();
    }

    wx.showLoading({ title: `全车证据(${index+1}/${this.data.truckPhotos.length})`, mask: true });
    uploadOnePhoto({
      traceEventId: traceId,
      filePath: this.data.truckPhotos[index].path,
      getHeader: this._buildHeader.bind(this),
      uploadRole: 'warehouse'
    }).then(() => {
      const photos = [...this.data.truckPhotos];
      photos[index].uploaded = true;
      this.setData({ truckPhotos: photos });
      this._uploadTruckPhotosWithEvidence(traceId, index + 1, onComplete);
    }).catch(() => {
      // 单张失败不阻塞后续（与原行为一致）
      this._uploadTruckPhotosWithEvidence(traceId, index + 1, onComplete);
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
