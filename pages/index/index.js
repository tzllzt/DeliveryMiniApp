// pages/index/index.js
// ==================== 服务器配置 ====================
const { BASE_URL, DB_NAME, LOGIN_EMAIL, LOGIN_PASSWORD, ACCOUNT_LABEL } = require('../../utils/config');
const { uploadPhotos, uploadOnePhoto, ensureCapability, _resetCapability } = require('../../utils/imageUploader');
console.log('[启动] 使用账号：', ACCOUNT_LABEL, '/', LOGIN_EMAIL);

// 高德地图 POI 搜索（免费 5000 次/天）
// 申请地址：https://lbs.amap.com → 控制台 → 应用管理 → 创建应用 → 添加 Key → 服务平台选「Web服务」
const AMAP_KEY = '524666419272fbd772c2ba6391f15188';

Page({
  data: {
    isAdmin: false, 
    historyList: [],
    searchWaybillNo: "", 
    waybill_no: "", 
    nodes: [], 
    activeNodeId: null, 
    displayNode: {},
    tempImages: [],      // 当前站点待上传的本地图片列表 [{path}]，最多 MAX_PHOTOS 张
    MAX_PHOTOS: 8,       // 单站签收照片上限
    isSubmitting: false, // 全局动作锁：防多次连点触发网络重叠
    isLoggedIn: false,   // 是否已登录后端
    isAllDone: false,    // 是否所有配送站均已完成
    
    // 导航 POI 选择
    showNavSheet: false,
    navResults: [],
    navLoading: false,

    // 批次相关
    showBatchSheet: false,
    batchList: [],

    // 路线缩略地图
    showRouteMap: false,
    showMapText: true,       // 控制是否显示地图上的完整地址名称
    mapMarkers: [],
    mapPolyline: [],
    mapCenterLat: 23.1,
    mapCenterLng: 113.3,
    routeTotalDistance: '',  // 总驾车距离
    routeTotalDuration: '',  // 总预计时间
    routeSegments: [],       // 每段距离 [{from, to, distText, durText}]

    // 司机当前位置 + 到目标站点的实时距离
    driverLat: null,
    driverLng: null,
    driverLocReady: false,     // 是否已成功获取司机位置
    driverToTargetDist: '',    // 司机 → 当前目标站 的驾车距离文本
    driverToTargetDur: '',     // 司机 → 当前目标站 的预计时间文本
    driverToTargetName: '',    // 当前目标站名称
    driverLocRefreshing: false,// 刷新位置中

    // 【D5 新增】回仓交接专用状态机
    returnStage: 'pending', // 'pending' | 'gps_done' | 'photo_ready' | 'completed'
    returnTime: '',
    returnGps: '',
    returnGpsLng: '',
    returnGpsLat: '',
    returnTraceId: null,
    returnPhotoPath: '',
    returnPhotoPreview: '',
    returnPhotoTime: ''
  },

  _sessionId: '', // Odoo 会话 Cookie
  _imgCache: {},  // 服务器图片 URL → 本地临时路径缓存
  _drivingRouteCache: {},  // 驾车距离缓存 { waybillNo: { segments, roadPoints } }
  _routeReqId: 0, // 查询序号：避免重复请求时旧请求弹错提示

  onLoad(options) {
    if (options && options.role === 'admin') this.setData({ isAdmin: true });
    const historyList = wx.getStorageSync('search_history') || [];
    this.setData({ historyList });
    this._loginOdoo(); // 启动时自动登录后端
    this._fetchDriverLocation(true); // 静默获取司机当前位置
  },

  /** ==================== 管理员专用：Excel 导入功能 ==================== **/
  
  onAdminUpload() {
    console.log('[管理员] 触发上传流程');
    wx.chooseMessageFile({
      count: 1,
      type: 'file',
      extension: ['xlsx', 'xlsm'],
      success: (res) => {
        const file = res.tempFiles[0];
        console.log('[管理员] 已选择文件:', file.name);
        wx.showModal({
          title: '确认上传',
          content: `将上传并解析：${file.name}\n支持标准模板和拿货单原表，重传同一批次会覆盖旧站点并尽量沿用原 YD 编号。`,
          success: (confirmRes) => {
            if (!confirmRes.confirm) return;
            this._uploadExcelToOdoo(file);
          }
        });
      }
    });
  },

  _uploadExcelToOdoo(file, retryLeft = 1) {
    wx.showLoading({ title: '解压读取中...', mask: true });
    const fs = wx.getFileSystemManager();
    const unzipPath = `${wx.env.USER_DATA_PATH}/unzipped_excel_${Date.now()}`;
    
    fs.unzip({
      zipFilePath: file.path,
      targetPath: unzipPath,
      success: (res) => {
        try {
          let sharedStrings = [];
          try {
            let ssXml = fs.readFileSync(`${unzipPath}/xl/sharedStrings.xml`, 'utf8');
            let siMatches = ssXml.match(/<si.*?>([\s\S]*?)<\/si>/g) || [];
            sharedStrings = siMatches.map(si => {
              let tMatches = si.match(/<t[^>]*>([\s\S]*?)<\/t>/g) || [];
              return tMatches.map(t => t.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#10;/g, '\n')).join('');
            });
          } catch(e) { }

          let sheetXml = fs.readFileSync(`${unzipPath}/xl/worksheets/sheet1.xml`, 'utf8');
          let rows = [];
          
          let rowMatches = sheetXml.match(/<row.*?>([\s\S]*?)<\/row>/g) || [];
          rowMatches.forEach(r => {
            let cells = [];
            let cMatches = r.match(/<c r="([A-Z]+)\d+"[^>]*>([\s\S]*?)<\/c>/g) || [];
            cMatches.forEach(c => {
              let colStrMatch = c.match(/r="([A-Z]+)\d+"/);
              if (!colStrMatch) return;
              let colStr = colStrMatch[1];
              let colIdx = 0;
              for(let i=0; i<colStr.length; ++i) {
                colIdx = colIdx * 26 + (colStr.charCodeAt(i) - 64);
              }
              colIdx--;
              
              let vMatch = c.match(/<v>([\s\S]*?)<\/v>/);
              let val = vMatch ? vMatch[1] : '';
              if(c.includes('t="s"')) {
                val = sharedStrings[parseInt(val)] || '';
              } else if(c.includes('t="inlineStr"')) {
                let isMatch = c.match(/<t[^>]*>([\s\S]*?)<\/t>/);
                val = isMatch ? isMatch[1].replace(/<[^>]+>/g, '') : '';
              } else if(c.includes('t="e"')) {
                val = '';
              }
              cells[colIdx] = val;
            });
            for (let i = 0; i < cells.length; i++) {
              if (cells[i] === undefined) cells[i] = '';
            }
            rows.push(cells);
          });
          
          try { fs.rmdirSync(unzipPath, true); } catch(e){}
          this._processAndSyncData(rows);
        } catch(e) {
          console.error(e);
          wx.hideLoading();
          wx.showModal({title: '解析失败', content: '无法读取文件内容，请确保为标准xlsx文件', showCancel: false});
        }
      },
      fail: (err) => {
        console.error("解压失败", err);
        wx.hideLoading();
        wx.showModal({title: '解析不支持', content: '不支持当前文件格式，请确保上传标准 .xlsx 文件', showCancel: false});
      }
    });
  },

  async _processAndSyncData(rows) {
    wx.showLoading({ title: '处理数据中...', mask: true });
    try {
      const { processExcelData } = require('../../utils/excel-processor.js');
      
      let flat = rows.map(r=>r.join('|')).join('\n');
      let batchMatch = flat.match(/[LP]C\d{13,14}/);
      let batchNo = batchMatch ? batchMatch[0] : "";
      let dateMatch = batchNo.match(/[LP]C(\d{8})/);
      let dateStr = dateMatch ? dateMatch[1] : new Date().toISOString().slice(0,10).replace(/-/g, '');
      
      let maxIdx = await this._getMaxWaybillSequence(dateStr, batchNo);
      let result = processExcelData(rows, maxIdx);
      
      if(!result || result.count === 0) throw "解析后内容为空，找不到货品数据";

      wx.showLoading({ title: '同步到 Odoo...', mask: true });
      await this._syncToOdooBatch(result);
      wx.hideLoading();
      
      wx.showModal({
        title: '上传成功',
        content: `批次: ${result.batchNo}\n共解析 ${result.count} 个站点记录\n已成功同步后台！`,
        showCancel: false,
        success: () => {
          if (result.batchNo) {
            this.setData({ searchWaybillNo: result.batchNo });
            this.fetchRouteData(result.batchNo);
          }
        }
      });
    } catch(e) {
      console.error("同步过程中发生错误:", e);
      let errMsg = String(e.message || e);
      if (e && e.data && e.data.message) {
        errMsg = e.data.message;
      } else if (typeof e === 'object') {
        try { errMsg = JSON.stringify(e); } catch(err){}
      }
      wx.hideLoading();
      wx.showModal({ title: '同步失败', content: errMsg, showCancel: false });
    }
  },

  async _getMaxWaybillSequence(dateStr, batchNo) {
    try {
      // 如果属于已有批次重传，找到该批次曾经分配过的最小号，以便完美覆盖
      if (batchNo) {
         const batchRecords = await this._callKw('logistics.dispatch.waybill', 'search_read', [
            [['remark', '=like', `%批次号:${batchNo}%`]]
         ], {
            fields: ['name'],
            order: 'name asc',
            limit: 1
         });
         if (batchRecords && batchRecords.length > 0) {
            let minNo = batchRecords[0].name; // e.g. YD2025010100001
            let numStr = minNo.slice(-5);
            return Math.max(parseInt(numStr, 10) - 1, 0); 
         }
      }

      // 如果是全新批次查当天的全局最大流水
      const records = await this._callKw('logistics.dispatch.waybill', 'search_read', [
        [['name', '=like', `YD${dateStr}%`]]
      ], {
        fields: ['name'],
        limit: 1,
        order: 'name desc'
      });
      if(records && records.length > 0) {
        let maxNo = records[0].name; 
        let numStr = maxNo.slice(-5);
        return parseInt(numStr, 10) || 0;
      }
      return 0;
    } catch(e) {
      console.warn("getMax sequence failed", e);
      return 0;
    }
  },

  async _syncToOdooBatch(result) {
    let grouped = {};
    result.items.forEach(item => {
      if(!grouped[item.waybill_no]) grouped[item.waybill_no] = [];
      grouped[item.waybill_no].push(item);
    });

    let batch_id = null;
    if (result.batchNo) {
      let existingBatch = await this._callKw("logistics.dispatch.batch", "search", [
        [["name", "=", result.batchNo]]
      ]);
      if (existingBatch && existingBatch.length > 0) {
        batch_id = existingBatch[0];
      } else {
        // 创建 batch 必须指定 warehouse_id
        let warehouseIds = await this._callKw("stock.warehouse", "search", [[]], { limit: 1 });
        let warehouse_id = (warehouseIds && warehouseIds.length > 0) ? warehouseIds[0] : 1;
        
        let newBatchId = await this._callKw("logistics.dispatch.batch", "create", [{
           "name": result.batchNo,
           "warehouse_id": warehouse_id
        }]);
        batch_id = typeof newBatchId === 'object' ? newBatchId[0] : newBatchId;
      }
    }

    const waybillNames = Object.keys(grouped);
    for (let idx = 0; idx < waybillNames.length; idx++) {
      const waybill_name = waybillNames[idx];
      const stops = grouped[waybill_name];
      const existing = await this._callKw("logistics.dispatch.waybill", "search", [
        [["name", "=", waybill_name]]
      ]);
      if (existing && existing.length > 0) {
        await this._callKw("logistics.dispatch.waybill", "unlink", [existing]);
      }
      
      let delivery_date = `${result.dateStr.slice(0,4)}-${result.dateStr.slice(4,6)}-${result.dateStr.slice(6,8)}`;

      let first = stops[0];
      let store_id = await this._findOrCreateStore(first.store_name, first.address);
      
      let stop_ids = stops.map((s, idxStop) => {
        let storeName = s.store_name ? s.store_name.trim() : '';
        let address = s.address ? s.address.trim() : '';
        let goodsInfo = s.goods_info ? s.goods_info.trim() : '';
        return [0, 0, {
          stop_seq: idxStop + 1,
          store_name: storeName,
          address: address,
          contact_name: s.contact_name || "",
          contact_phone: s.contact_phone || "",
          lat: s.lat ? parseFloat(s.lat) || 0 : 0,
          lng: s.lng ? parseFloat(s.lng) || 0 : 0,
          goods_info: goodsInfo
        }];
      });

      let data = {
        name: waybill_name,
        waybill_no: waybill_name,
        delivery_date: delivery_date,
        remark: result.batchNo ? `批次号:${result.batchNo}` : "",
        stop_ids: stop_ids,
        store_id: store_id,
        route_seq: idx + 1
      };
      if (batch_id) data.batch_id = batch_id;
      
      await this._callKw("logistics.dispatch.waybill", "create", [data]);

      await new Promise((resolve, reject) => {
        let stops_payload = stops.map((s, idx) => ({
            stop_seq: idx + 1,
            store_name: (s.store_name || "").trim(),
            address: (s.address || "").trim(),
            contact_name: s.contact_name || "",
            contact_phone: s.contact_phone || "",
            lat: s.lat ? parseFloat(s.lat) || 0 : 0,
            lng: s.lng ? parseFloat(s.lng) || 0 : 0,
            goods_info: (s.goods_info || "").trim()
        }));
        
        wx.request({
            url: `${BASE_URL}/api/mini/logistics/waybills/${waybill_name}/stops`,
            data: {
                batch_no: result.batchNo || "",
                driver_name: "",
                vehicle_no: "",
                stops: stops_payload
            },
            method: "POST",
            header: this._buildHeader("application/json"),
            success: (res) => {
                if (res.data && res.data.ok) resolve();
                else reject("Trace table sync failed: " + (res.data ? res.data.message : ""));
            },
            fail: reject
        });
      });
    }
  },

  async _findOrCreateStore(name, address) {
      if (!name) name = "未知门店";
      let existing = await this._callKw("res.partner", "search", [
          ["&", ["name", "=", name], ["is_logistics_store", "=", true]]
      ]);
      if (existing && existing.length > 0) return existing[0];
      
      let newId = await this._callKw("res.partner", "create", [{
          name: name,
          street: address || "",
          is_logistics_store: true
      }]);
      return typeof newId === 'object' ? newId[0] : newId;
  },

  // ==================== 后端登录 ====================
  _loginOdoo() {
    wx.request({
      url: `${BASE_URL}/web/session/authenticate`,
      method: 'POST',
      header: { 'Content-Type': 'application/json' },
      data: {
        jsonrpc: '2.0',
        params: {
          db: DB_NAME,
          login: LOGIN_EMAIL,
          password: LOGIN_PASSWORD
        }
      },
      success: (res) => {
        // 从响应头中提取 session_id
        const cookies = res.header['Set-Cookie'] || res.header['set-cookie'] || '';
        const match = cookies.match(/session_id=([^;]+)/);
        if (match) {
          this._sessionId = match[1];
          this.setData({ isLoggedIn: true });
          console.log('[登录] 成功，session_id:', this._sessionId);
        } else if (res.data && res.data.result && res.data.result.uid) {
          this.setData({ isLoggedIn: true });
          console.log('[登录] 成功 (uid:', res.data.result.uid, ')');
        } else {
          console.error('[登录] 失败:', res.data);
          wx.showToast({ title: '后端登录失败', icon: 'none' });
        }
        // 登录成功后用带 session 的 header 重新拉 capability，覆盖启动时的匿名结果
        if (match || (res.data && res.data.result && res.data.result.uid)) {
          _resetCapability();
          ensureCapability(this._buildHeader.bind(this)).then(c => console.log('[capability] 登录后重拉:', c));
        }
      },
      fail: (err) => {
        console.error('[登录] 网络错误:', err);
        wx.showToast({ title: '无法连接服务器', icon: 'none' });
      }
    });
  },

  // 构建请求头（自动携带登录态 Cookie）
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
          params: {
            model,
            method,
            args,
            kwargs
          }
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
    return node.waybill_no || this.data.waybill_no;
  },

  _fetchStopsByWaybill(waybillNo) {
    return new Promise((resolve, reject) => {
      wx.request({
        url: `${BASE_URL}/api/mini/logistics/waybills/${waybillNo}/stops?_t=${Date.now()}`,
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
      { fields: ['name', 'waybill_no', 'route_seq', 'store_name'], order: 'route_seq asc, id asc' }
    ).then((rows) => {
      const waybills = Array.isArray(rows) ? rows.filter(r => (r.waybill_no || r.name)) : [];
      if (!waybills.length) throw new Error('batch_not_found');

      return Promise.all(
        waybills.map(w => {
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
              // 批次模式下强制使用“运单号_站序”作为前端节点键，避免不同运单的 stop_id 冲突
              node_id: `${bizWaybillNo}_${stop.stop_seq || idx + 1}`
            });
          });
        });

        return {
          waybill_no: batchNo,
          batch_no: batchNo,
          is_batch_route: true,
          stops: mergedStops
        };
      });
    });
  },

  // ==================== 图片下载（解决跨设备不可见问题） ====================
  // ==================== 图片下载（跨设备兼容） ====================
  _downloadServerImage(url) {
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
            resolve(url); // 下载失败保留原始 URL
          }
        },
        fail: () => resolve(url)
      });
    });
  },

  _resolveNodeImages() {
    const node = this.data.displayNode;
    const urls = (Array.isArray(node._serverUrls) && node._serverUrls.length)
      ? node._serverUrls
      : (Array.isArray(node.displayImages) ? node.displayImages.filter(u => u && (u.startsWith('http://') || u.startsWith('https://'))) : []);
    if (!urls.length) return;

    Promise.all(urls.map(u => this._downloadServerImage(u))).then(localPaths => {
      if (this.data.activeNodeId !== node.node_id) return;
      const nodes = [...this.data.nodes];
      const idx = nodes.findIndex(n => n.node_id === node.node_id);
      if (idx === -1) return;
      nodes[idx].displayImages = localPaths.filter(Boolean);
      nodes[idx].displayImage = nodes[idx].displayImages[0] || '';
      this.setData({ nodes, displayNode: nodes[idx] });
    });
  },

  // ==================== 司机当前位置 ====================
  /**
   * 获取司机当前 GPS 位置
   * @param {boolean} silent 静默模式：失败不弹 toast，仅控制台提示
   */
  _fetchDriverLocation(silent = false) {
    this.setData({ driverLocRefreshing: true });
    wx.getLocation({
      type: 'gcj02',
      isHighAccuracy: true,
      success: (res) => {
        console.log('[DriverLoc] 司机位置:', res.latitude, res.longitude);
        this.setData({
          driverLat: res.latitude,
          driverLng: res.longitude,
          driverLocReady: true,
          driverLocRefreshing: false,
          mapCenterLat: res.latitude,
          mapCenterLng: res.longitude
        });

        // 触发居中到当前司机的位置
        if (this.data.showRouteMap) {
          const mapCtx = wx.createMapContext('routeMap', this);
          mapCtx.moveToLocation();
        }

        // 拿到位置后立即重算到目标站的距离 + 刷新地图标记
        this._calcDriverToTarget();
        this._refreshMapMarkersWithDriver();
        if (!silent) wx.showToast({ title: '地图已定位并居中', icon: 'success' });
      },
      fail: (err) => {
        console.warn('[DriverLoc] 获取位置失败:', err);
        this.setData({ driverLocRefreshing: false });
        if (!silent) wx.showToast({ title: '无法获取位置，请开启定位权限', icon: 'none' });
      }
    });
  },

  // 用户手动点击刷新位置按钮
  refreshDriverLocation() {
    this._fetchDriverLocation(false);
  },

  /**
   * 算"司机当前位置 → 当前目标站"的驾车距离
   * 当前目标站 = CURRENT 状态的站，若没有（全部已送达）则无需计算
   */
  _calcDriverToTarget() {
    const { driverLat, driverLng, nodes } = this.data;
    if (!driverLat || !driverLng || !nodes || !nodes.length) return;
    const target = nodes.find(n => n.status === 'CURRENT');
    if (!target || !target.lat || !target.lng) {
      // 没有当前目标（全部已完成），清空
      this.setData({ driverToTargetDist: '', driverToTargetDur: '', driverToTargetName: '' });
      return;
    }

    const origin = `${driverLng},${driverLat}`;
    const dest = `${parseFloat(target.lng)},${parseFloat(target.lat)}`;
    console.log('[DriverLoc] 司机→目标 API:', target.store_name);

    wx.request({
      url: `https://restapi.amap.com/v3/direction/driving?origin=${origin}&destination=${dest}&key=${AMAP_KEY}&extensions=base&strategy=0`,
      success: (res) => {
        const data = res.data;
        if (data && data.status === '1' && data.route && data.route.paths && data.route.paths.length > 0) {
          const path = data.route.paths[0];
          const distM = parseInt(path.distance) || 0;
          const durS = parseInt(path.duration) || 0;
          this.setData({
            driverToTargetDist: distM >= 1000 ? (distM / 1000).toFixed(1) + ' km' : distM + ' m',
            driverToTargetDur: durS >= 3600 ? Math.floor(durS / 3600) + ' 小时 ' + Math.round((durS % 3600) / 60) + ' 分钟' : Math.round(durS / 60) + ' 分钟',
            driverToTargetName: target.store_name || ''
          });
          console.log('[DriverLoc] 司机→目标:', distM, 'm', durS, 's');
        } else {
          console.warn('[DriverLoc] 司机→目标 API 异常:', data && data.info);
        }
      },
      fail: (err) => console.error('[DriverLoc] 司机→目标 请求失败:', err)
    });
  },

  /**
   * 刷新地图标记：把司机位置以蓝色圆点加到现有 markers 上（或替换已有的司机标记）
   */
  _refreshMapMarkersWithDriver() {
    const { driverLat, driverLng, mapMarkers } = this.data;
    if (!driverLat || !driverLng || !mapMarkers.length) return;
    // 移除旧司机标记（id = 9999）
    const others = mapMarkers.filter(m => m.id !== 9999);
    const driverMarker = {
      id: 9999,
      latitude: driverLat,
      longitude: driverLng,
      width: 1,
      height: 1,
      iconPath: '/assets/qisuda-avatar.png', // 用极小透明占位，避免默认红色地图 pin 抢视觉
      label: {
        content: '我',
        color: '#ffffff',
        fontSize: 12,
        anchorX: -12,
        anchorY: -10,
        borderRadius: 18,
        bgColor: '#0052d9',
        padding: 6,
        textAlign: 'center'
      },
      callout: {
        content: '',
        display: 'BYCLICK',
        fontSize: 11,
        borderRadius: 8,
        padding: 6,
        color: '#ffffff',
        bgColor: '#0052d9',
        borderColor: '#0052d9',
        borderWidth: 1,
        textAlign: 'center'
      }
    };
    this.setData({ mapMarkers: [...others, driverMarker] });
  },

  // ==================== 路线缩略地图 ====================
  _buildRouteMapData(stops) {
    const validStops = stops.filter(s => s.lat && s.lng && parseFloat(s.lat) && parseFloat(s.lng));
    if (!validStops.length) return { mapMarkers: [], mapPolyline: [], showRouteMap: false };

    // 构建标记点：每站一个编号气泡标注
    const markers = validStops.map((s, idx) => {
      const isCompleted = s.status === 'COMPLETED';
      const isCurrent = s.status === 'CURRENT';
      return {
        id: idx,
        latitude: parseFloat(s.lat),
        longitude: parseFloat(s.lng),
        width: 24,
        height: 24,
        label: {
          content: String(idx + 1),
          color: '#ffffff',
          fontSize: 12,
          anchorX: -5,
          anchorY: -12,
          borderRadius: 12,
          bgColor: isCurrent ? '#07c160' : (isCompleted ? '#969799' : '#1989fa'),
          padding: 4,
          textAlign: 'center'
        },
        callout: {
          content: (s.store_name || '').slice(0, 12),
          display: this.data.showMapText ? 'ALWAYS' : 'BYCLICK',
          fontSize: 11,
          borderRadius: 4,
          padding: 4,
          color: '#323233',
          bgColor: '#ffffff',
          borderColor: isCurrent ? '#07c160' : '#dcdee0',
          borderWidth: 1,
          textAlign: 'center'
        }
      };
    });

    // 单站时无需连线；多站时才构建路线连线
    const points = validStops.map(s => ({ latitude: parseFloat(s.lat), longitude: parseFloat(s.lng) }));
    const polyline = validStops.length >= 2 ? [{
      points,
      color: '#07c160',
      width: 8,
      borderColor: '#059F4D',
      borderWidth: 1,
      dottedLine: false,
      arrowLine: true
    }] : [];

    // 计算地图中心点
    const lats = validStops.map(s => parseFloat(s.lat));
    const lngs = validStops.map(s => parseFloat(s.lng));
    const centerLat = (Math.min(...lats) + Math.max(...lats)) / 2;
    const centerLng = (Math.min(...lngs) + Math.max(...lngs)) / 2;

    return { mapMarkers: markers, mapPolyline: polyline, mapCenterLat: centerLat, mapCenterLng: centerLng, showRouteMap: true };
  },

  /**
   * 调用高德驾车路线规划 API，获取各站点间实际驾车距离/时间，以及真实道路轨迹
   * 在 _buildRouteMapData 之后调用，异步更新地图 polyline 和距离信息
   */
  /**
   * 调用高德驾车路线规划 API，获取各站点间实际驾车距离/时间和真实道路轨迹
   * 串行 + 350ms 间隔，避免触发高德 QPS 限流；结果按运单号缓存
   */
  _calculateDrivingRoute(stops) {
    const validStops = stops.filter(s => s.lat && s.lng && parseFloat(s.lat) && parseFloat(s.lng));
    if (validStops.length < 2) {
      console.log('[DrivingRoute] 有效站点不足 2 个，跳过');
      return;
    }

    const waybillNo = this.data.waybill_no;
    const currentIdx = validStops.findIndex(s => s.status === 'CURRENT');

    // ---- 缓存命中：直接用上次结果，只刷新 done/current 状态 ----
    const cached = this._drivingRouteCache[waybillNo];
    if (cached && cached.segments.length === validStops.length - 1) {
      console.log('[DrivingRoute] 命中缓存，跳过 API 调用');
      const refreshed = cached.segments.map((seg, i) => ({
        ...seg,
        done: validStops[i + 1].status === 'COMPLETED',
        current: (i + 1 === currentIdx)
      }));
      this._onDrivingRouteReady(refreshed, cached.roadPoints);
      return;
    }

    const total = validStops.length - 1;
    console.log('[DrivingRoute] 开始顺序计算', total, '段驾车距离（间隔 350ms）');

    // 预构建每段信息
    const tasks = [];
    for (let i = 0; i < total; i++) {
      tasks.push({
        origin: `${parseFloat(validStops[i].lng)},${parseFloat(validStops[i].lat)}`,
        dest: `${parseFloat(validStops[i + 1].lng)},${parseFloat(validStops[i + 1].lat)}`,
        from: validStops[i].store_name || '',
        to: validStops[i + 1].store_name || '',
        done: validStops[i + 1].status === 'COMPLETED',
        current: (i + 1 === currentIdx)
      });
    }

    const segments = [];
    const allRoadPoints = [];
    const self = this;

    const fetchOne = (idx) => {
      if (idx >= total) {
        // 全部完成 → 缓存 & 渲染
        self._drivingRouteCache[waybillNo] = { segments, roadPoints: allRoadPoints };
        self._onDrivingRouteReady(segments, allRoadPoints);
        return;
      }
      const task = tasks[idx];
      wx.request({
        url: `https://restapi.amap.com/v3/direction/driving?origin=${task.origin}&destination=${task.dest}&key=${AMAP_KEY}&extensions=all&strategy=0`,
        success: (res) => {
          const data = res.data;
          if (data && data.status === '1' && data.route && data.route.paths && data.route.paths.length > 0) {
            const path = data.route.paths[0];
            const distM = parseInt(path.distance) || 0;
            const durS = parseInt(path.duration) || 0;
            console.log(`[DrivingRoute] ${idx + 1}/${total} ${task.from}→${task.to}: ${distM}m ${durS}s`);
            segments[idx] = {
              from: task.from, to: task.to, distM, durS,
              distText: distM >= 1000 ? (distM / 1000).toFixed(1) + ' km' : distM + ' m',
              durText: durS >= 3600 ? Math.floor(durS / 3600) + 'h' + Math.round((durS % 3600) / 60) + 'min' : Math.round(durS / 60) + ' min',
              done: task.done, current: task.current
            };
            const roadPoints = [];
            (path.steps || []).forEach(step => {
              if (step.polyline) {
                step.polyline.split(';').forEach(p => {
                  const [lng, lat] = p.split(',');
                  if (lng && lat) roadPoints.push({ longitude: parseFloat(lng), latitude: parseFloat(lat) });
                });
              }
            });
            allRoadPoints[idx] = roadPoints;
          } else {
            console.warn(`[DrivingRoute] ${idx + 1}/${total} 异常:`, data && data.info);
            segments[idx] = { from: task.from, to: task.to, distText: '--', durText: '--', distM: 0, durS: 0, done: task.done, current: task.current };
            allRoadPoints[idx] = [];
          }
        },
        fail: (err) => {
          console.error(`[DrivingRoute] ${idx + 1}/${total} 失败:`, err);
          segments[idx] = { from: task.from, to: task.to, distText: '--', durText: '--', distM: 0, durS: 0, done: task.done, current: task.current };
          allRoadPoints[idx] = [];
        },
        complete: () => {
          // 等 350ms 再发下一个，严格控制 QPS
          setTimeout(() => fetchOne(idx + 1), 350);
        }
      });
    };

    fetchOne(0);
  },

  /** 所有段驾车路线全部返回后，汇总并更新 UI */
  _onDrivingRouteReady(segments, allRoadPoints) {
    // 汇总全部段的距离和时间（不分已完成/未完成，展示完整路线的总计）
    let totalDist = 0, totalDur = 0;
    segments.forEach(seg => {
      totalDist += seg.distM || 0;
      totalDur += seg.durS || 0;
    });

    // 如果所有段都返回 0 或失败，说明 API 不可用或坐标有问题
    if (totalDist === 0) {
      console.warn('[DrivingRoute] 所有段距离为 0，可能 API 无法计算或坐标异常');
      this.setData({ routeTotalDistance: '', routeTotalDuration: '', routeSegments: [] });
      return;
    }

    const totalDistText = totalDist >= 1000 ? (totalDist / 1000).toFixed(1) + ' km' : totalDist + ' m';
    const totalDurText = totalDur >= 3600
      ? Math.floor(totalDur / 3600) + ' 小时 ' + Math.round((totalDur % 3600) / 60) + ' 分钟'
      : Math.round(totalDur / 60) + ' 分钟';

    console.log('[DrivingRoute] 总计:', totalDistText, totalDurText);

    // 拼接全部真实道路轨迹
    let mergedPoints = [];
    allRoadPoints.forEach(pts => {
      if (pts && pts.length) mergedPoints = mergedPoints.concat(pts);
    });

    const updateData = {
      routeTotalDistance: totalDistText,
      routeTotalDuration: totalDurText,
      routeSegments: segments
    };

    // 用真实道路轨迹替换直线连线
    if (mergedPoints.length > 1) {
      updateData.mapPolyline = [{
        points: mergedPoints,
        color: '#07c160',
        width: 8,
        borderColor: '#059F4D',
        borderWidth: 1,
        dottedLine: false,
        arrowLine: true
      }];
    }

    this.setData(updateData);
  },

  // 切换地图上方门店名称显示/隐藏
  toggleMapText() {
    const newVal = !this.data.showMapText;
    this.setData({ showMapText: newVal });
    this._updateMarkerTextVisibility();
  },

  _updateMarkerTextVisibility() {
    const { mapMarkers, showMapText } = this.data;
    const newMarkers = mapMarkers.map(m => {
      // 司机节点的 ID 为 9999 定位标不隐藏文字
      if (m.id !== 9999 && m.callout) {
        m.callout.display = showMapText ? 'ALWAYS' : 'BYCLICK';
      }
      return m;
    });
    this.setData({ mapMarkers: newMarkers });
  },

  toggleRouteMap() {
    this.setData({ showRouteMap: !this.data.showRouteMap });
  },

  // 点击地图上的标记 → 切换到对应站点（忽略司机位置标记 id=9999）
  onMapMarkerTap(e) {
    const idx = e.markerId;
    if (idx === 9999) return; // 司机标记不触发切站
    const validStops = this.data.nodes.filter(s => s.lat && s.lng && parseFloat(s.lat) && parseFloat(s.lng));
    const node = validStops[idx];
    if (node) {
      this.setData({ activeNodeId: node.node_id, displayNode: node, tempImages: [] });
      this._resolveNodeImages();
    }
  },

  // ==================== 搜索相关（仍为 Mock，等待查单接口） ====================
  clearInput() {
    this.setData({ searchWaybillNo: "" });
    // 清除单号同时回到首页
    this.resetToEmpty();
  },

  // 刷新当前运单数据
  refreshData() {
    const waybillNo = this.data.waybill_no;
    if (!waybillNo) return wx.showToast({ title: '暂无运单可刷新', icon: 'none' });
    this.fetchRouteData(waybillNo);
  },

  resetToEmpty() {
    this.setData({
      waybill_no: "",
      nodes: [],
      activeNodeId: null,
      displayNode: {},
      tempImages: [],
      isAllDone: false,
      isSubmitting: false,
      // D2: 补清搜索单号
      searchWaybillNo: "",
      // 重置路线距离数据
      routeTotalDistance: '',
      routeTotalDuration: '',
      routeSegments: [],
      mapMarkers: [],
      mapPolyline: [],
      showRouteMap: false,
      // 重置司机→目标距离（保留 driverLat/Lng 免得重新授权）
      driverToTargetDist: '',
      driverToTargetDur: '',
      driverToTargetName: '',
      // D5: 重置回仓状态
      returnStage: 'pending',
      returnTime: '',
      returnGps: '',
      returnGpsLng: '',
      returnGpsLat: '',
      returnTraceId: null,
      returnPhotoPath: '',
      returnPhotoPreview: '',
      returnPhotoTime: ''
    });
  },

  onInputWaybill(e) { this.setData({ searchWaybillNo: e.detail.value }); },

  scanCode() {
    wx.scanCode({
      success: (res) => { this.setData({ searchWaybillNo: res.result }); this.onSearch(); }
    });
  },

  // 【新增】真实获取路线数据接口
  fetchRouteData(waybillNo) {
    const reqId = ++this._routeReqId;
    // 先把登录态等待抽成 Promise，保证 showLoading/hideLoading 严格一一对应
    this._ensureLoggedIn()
      .then(() => this._doFetchRoute(waybillNo, reqId))
      .catch((msg) => {
        if (reqId !== this._routeReqId) return;
        wx.showToast({ title: msg || '连接失败', icon: 'none' });
      });
  },

  // 确保已登录；未登录则等待 _loginOdoo 完成，最多 3 秒
  _ensureLoggedIn() {
    if (this.data.isLoggedIn) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let waited = 0;
      const tick = 300;
      const timer = setInterval(() => {
        waited += tick;
        if (this.data.isLoggedIn) {
          clearInterval(timer);
          resolve();
        } else if (waited >= 3000) {
          clearInterval(timer);
          reject('后端连接超时，请重试');
        }
      }, tick);
    });
  },

  _doFetchRoute(waybillNo, reqId) {
    // 【关键修复】发起新搜索或货单同步前，必须清空临时照片缓存，防止图片串流
    this.setData({ 
      tempImages: [] 
    });
    wx.showLoading({ title: '正在同步货单...', mask: true });
    wx.request({
      url: `${BASE_URL}/api/mini/logistics/waybills/${waybillNo}/stops?_t=${Date.now()}`,
      method: 'GET',
      header: this._buildHeader(),
      timeout: 10000, // 10 秒硬超时，避免无限转圈
      success: (res) => {
        if (reqId !== this._routeReqId) return;
        wx.hideLoading(); // 成功到达网络层即释放遮罩，modal/toast 不会被 mask 挡住
        const body = res.data;
        const statusCode = res.statusCode;

        if (body && body.ok && body.data) {
          const cachedProgress = wx.getStorageSync(`progress_${waybillNo}`) || {};
          this.processBackendData(body.data, cachedProgress);
          this._pushHistory(waybillNo);
        } else if (statusCode === 404) {
          this._tryFetchBatchRoute(waybillNo)
            .then((batchData) => {
              if (reqId !== this._routeReqId) return;
              const cachedProgress = wx.getStorageSync(`progress_${waybillNo}`) || {};
              this.processBackendData(batchData, cachedProgress);
              this._pushHistory(waybillNo);
            })
            .catch(() => {
              if (reqId !== this._routeReqId) return;
              // 后端 /stops 查的是"运单站点表 waybill_stop"，而不是"留痕事件 trace_event"。
              // 两张表完全独立，光在 Trace Events 里建留痕事件不会让这里出结果。
              wx.showModal({
                title: `单号 ${waybillNo} 未找到站点`,
                content: '未找到对应运单；若输入的是批次号，也未找到该批次下的运单站点。\n\n请先在 Odoo 的运单/停靠点主数据表中确认已导入完成后再查询。',
                showCancel: false,
                confirmText: '知道了'
              });
            });
        } else if (statusCode === 401 || statusCode === 403) {
          if (reqId !== this._routeReqId) return;
          this.setData({ isLoggedIn: false });
          this._sessionId = '';
          this._loginOdoo();
          wx.showToast({ title: '登录已失效，请重试', icon: 'none' });
        } else {
          if (reqId !== this._routeReqId) return;
          const msg = (body && body.message) ? body.message : `获取失败 (${statusCode || '未知'})`;
          wx.showToast({ title: msg, icon: 'none' });
        }
      },
      fail: (err) => {
        if (reqId !== this._routeReqId) return;
        wx.hideLoading();
        const isTimeout = err && /timeout/i.test(err.errMsg || '');
        wx.showToast({ title: isTimeout ? '请求超时，请检查网络' : '网络请求失败', icon: 'none' });
      }
    });
  },

  // 仅在查询成功后写入历史记录，避免错误单号污染本地缓存
  _pushHistory(waybillNo) {
    let history = [...this.data.historyList];
    history = history.filter(item => item !== waybillNo);
    history.unshift(waybillNo);
    if (history.length > 5) history.pop();
    wx.setStorageSync('search_history', history);
    this.setData({ historyList: history });
  },

  // 处理后端返回的数据，映射到小程序状态机（地理围栏加固版）
  processBackendData(data, cachedProgress = {}) {
    const waybillNo = data.waybill_no;
    // 批次模式判断：优先看后端字段，兜底看单号前缀（LC/PC= 批次号，YD= 子运单号）
    const isBatchRoute = !!data.is_batch_route
      || /^[LP]C/i.test(waybillNo)
      || /^[LP]C/i.test(this.data.searchWaybillNo);
    const rawStopsAll = data.stops || [];

    // 0. 名字兼容策略：防止 Excel 漏传店名或店名直接是经纬度导致被过滤
    const rawStops = rawStopsAll.filter(stop => {
      const name = (stop.store_name || '').trim();
      if (!name) stop.store_name = `坐标点站`;
      return true;
    });

    // 1. 【有条件去重】只有批次模式（搜批次号 LC...）才合并同名门店。
    // 批次模式下，同一个店有多个不同运单要送，合并后司机一次打卡，底层自动多发 trace。
    // 普通单运单查询（搜 YD...）绝对不合并，每个站点独立打卡，避免图片串联 Bug。
    let cleanStops;
    if (isBatchRoute) {
      cleanStops = [];
      rawStops.forEach(newStop => {
        const name = (newStop.store_name || '').trim();
        const existing = cleanStops.find(e => (e.store_name || '').trim() === name);
        if (existing) {
          existing._merged_count = (existing._merged_count || 1) + 1;
          existing._merged_waybills = existing._merged_waybills || [existing.waybill_no];
          if (!existing._merged_waybills.includes(newStop.waybill_no)) {
            existing._merged_waybills.push(newStop.waybill_no);
          }
        } else {
          newStop._merged_count = 1;
          newStop._merged_waybills = [newStop.waybill_no || waybillNo];
          cleanStops.push(newStop);
        }
      });
      cleanStops.forEach(s => {
        if (s._merged_count > 1) {
          s.store_name = `${s.store_name} (含${s._merged_count}单)`;
        }
      });
    } else {
      // 普通运单：直接原样使用，不做任何合并
      cleanStops = rawStops.map(s => ({
        ...s,
        _merged_count: 1,
        _merged_waybills: [s.waybill_no || waybillNo]
      }));
    }

    // 2. 基础映射：映射到小程序内部状态
    let processStops = cleanStops.map((stop, idx) => {
      let status = 'PENDING';
      let action_state = 'WAIT_DEPART';

      const backendStatus = String(stop.status).toUpperCase();
      const definitiveNodeId = (stop.node_id || idx) + '_driver';
      const nodeCache = (cachedProgress && cachedProgress[definitiveNodeId]) || {};
      const cacheCompleted = !isBatchRoute && nodeCache.status === 'COMPLETED';
      const cachedActionState = !isBatchRoute ? nodeCache.action_state : '';

      if (backendStatus === 'COMPLETED' || stop.status === 'signed' || backendStatus === 'SIGNED' || cacheCompleted) {
        status = 'COMPLETED';
        action_state = 'COMPLETED';
      } else if (backendStatus === 'LEAVED') {
        status = 'CURRENT';
        action_state = 'IN_TRANSIT';
      } else if (backendStatus === 'ARRIVED') {
        status = 'CURRENT';
        action_state = 'WAIT_UPLOAD';
      } else if (backendStatus === 'CURRENT') {
        status = 'CURRENT';
        action_state = cachedActionState || 'WAIT_DEPART';
      }
      
      const originalName = stop.store_name || '';
      let lat = stop.lat;
      let lng = stop.lng;
      let displayName = originalName;

      if (originalName.includes('经度') || originalName.includes('纬度')) {
        const lngMatch = originalName.match(/经度[:：]\s*([\d\.]+)/);
        const latMatch = originalName.match(/纬度[:：]\s*([\d\.]+)/);
        if (lngMatch && latMatch) {
          lng = parseFloat(lngMatch[1]);
          lat = parseFloat(latMatch[1]);
          displayName = `坐标点站 (${idx + 1})`; 
        }
      }

      // 图片恢复策略：优先后端返回 → 本地缓存 → 凭证拼接
      // 【核心修复】过滤证据图片：司机端主要展示签收过程的照片 (trace_type === 'sign')
      let restoredImages = [];
      const allServerImages = Array.isArray(stop.evidence_images) ? stop.evidence_images : [];
      const driverImages = allServerImages.filter(img => {
        if (img.trace_type) return img.trace_type === 'sign';
        return img.upload_role !== 'warehouse';
      });
      
      if (driverImages.length) {
        // 后端提供了图片信息; 始终走 BASE_URL 域名避免 OSS 直链在真机被拦截
        restoredImages = driverImages.map(img => {
          return img.image_access_key ? `${BASE_URL}/logistics_trace/evidence-images/${img.image_access_key}` : '';
        }).filter(Boolean);
      }
      // 本地缓存兜底: 优先用远端 URL/access_key, 跳过本地临时路径(跨设备无效)
      if (!restoredImages.length) {
        if (Array.isArray(nodeCache.remoteImageUrls) && nodeCache.remoteImageUrls.length) {
          restoredImages = nodeCache.remoteImageUrls.slice();
        } else if (Array.isArray(nodeCache.imageAccessKeys) && nodeCache.imageAccessKeys.length) {
          restoredImages = nodeCache.imageAccessKeys.map(k => `${BASE_URL}/logistics_trace/evidence-images/${k}`);
        } else if (nodeCache.remoteImageUrl) {
          restoredImages = [nodeCache.remoteImageUrl];
        } else if (nodeCache.image_access_key) {
          restoredImages = [`${BASE_URL}/logistics_trace/evidence-images/${nodeCache.image_access_key}`];
        }
        // 不兜底 nodeCache.displayImages / displayImage, 它们可能是跨设备无效的本地路径
      }
      // 提取 access_keys 用于缓存和凭证显示
      const driverKeys = driverImages.map(img => img.image_access_key).filter(Boolean);

      return {
        ...stop,
        display_seq: idx + 1,
        store_name: displayName,
        status,
        action_state,
        displayImages: restoredImages,
        _serverUrls: restoredImages.slice(),
        displayImage: restoredImages[0] || '',
        remoteImageUrls: nodeCache.remoteImageUrls || [],
        remoteImageUrl: nodeCache.remoteImageUrl || '',
        imageAccessKeys: driverKeys.length ? driverKeys : (nodeCache.imageAccessKeys || []),
        image_access_key: (driverKeys[0] || nodeCache.image_access_key || ''),
        photoTime: nodeCache.photoTime || '',
        departTime: nodeCache.departTime || '',
        arriveTime: nodeCache.arriveTime || '',
        evidence_images: allServerImages,
        driver_images: driverImages,
        lat, lng
      };
    });

    // 3. 全部配送完成后走独立"回仓交接"卡片（见 WXML 末尾 handover-card）
    // 过去在这里硬塞一个 node_id=999 的"返回仓库"假节点，语义混乱且无法承载
    // "再次获取 GPS + 拍车位照片"的交接流程，已移除。

    // 4. 【线性哨兵】强制流程连续性
    let firstUnfinishedIdx = -1;
    for (let i = 0; i < processStops.length; i++) {
        const stop = processStops[i];
        if (firstUnfinishedIdx !== -1) {
            if (stop.status !== 'COMPLETED') {
                stop.status = 'PENDING';
                stop.action_state = 'WAIT_DEPART';
            }
        } else {
            if (stop.status !== 'COMPLETED') {
                firstUnfinishedIdx = i;
                stop.status = 'CURRENT'; 
            }
        }
    }

    // 5. 最终终结判定与数据下发
    const allDone = processStops.every(s => s.status === 'COMPLETED');
    let currentNode;
    
    if (allDone) {
        currentNode = processStops[processStops.length - 1]; 
        
        // 【D5 增强】配送完成后，加载回仓交接缓存
        const returnCache = wx.getStorageSync(`return_${waybillNo}`);
        if (returnCache) {
          this.setData({
            returnStage: returnCache.stage || 'pending',
            returnTime: returnCache.time || '',
            returnGps: returnCache.gps || '',
            returnGpsLng: returnCache.gpsLng || this._splitGps(returnCache.gps).lng,
            returnGpsLat: returnCache.gpsLat || this._splitGps(returnCache.gps).lat,
            returnTraceId: returnCache.trace_id || null,
            returnPhotoPath: returnCache.photoPath || '',
            returnPhotoPreview: returnCache.photoPreview || '',
            returnPhotoTime: returnCache.photoTime || ' '
          });
        }

        if (!this.data.isAllDone) {
          wx.showModal({ title: '配送任务已完成', content: '全部站点已送达归档，请前往回仓交接环节。', showCancel: false, confirmText: '知道了' });
        }
    } else {
        currentNode = processStops.find(n => n.status === 'CURRENT') || processStops[0];
    }

    // 构建路线地图数据
    const mapData = this._buildRouteMapData(processStops);

    this.setData({
      waybill_no: waybillNo,
      nodes: processStops,
      activeNodeId: currentNode ? currentNode.node_id : null,
      displayNode: currentNode || {},
      tempImages: [],
      isAllDone: allDone,
      ...mapData
    });
    // 下载当前节点的服务器图片到本地（解决跨设备白图问题）
    this._resolveNodeImages();
    // 异步计算各站点间实际驾车距离（多站才有意义）
    this._calculateDrivingRoute(processStops);
    // 计算司机→当前目标站的实时距离；若司机位置还没拿到就尝试再取一次
    if (this.data.driverLocReady) {
      this._calcDriverToTarget();
      this._refreshMapMarkersWithDriver();
    } else {
      this._fetchDriverLocation(true);
    }
  },

  onSelectHistory(e) {
    const waybill = e.currentTarget.dataset.waybill;
    if (!waybill) return;
    // 点击历史记录时，重新触发统一的 API 以兼容批次号
    this.setData({ searchWaybillNo: waybill }, () => {
      this.onSearch();
    });
  },

  onClearHistory() {
    wx.showModal({
      title: '提示',
      content: '确认清空历史记录吗？',
      success: (res) => {
        if (res.confirm) {
          wx.setStorageSync('search_history', []);
          this.setData({ historyList: [] });
        }
      }
    });
  },

  // 恢复最简模式：无论是搜什么单号/批次，统统直接传给后端去渲染路线地图
  onSearch() {
    const query = this.data.searchWaybillNo.trim();
    if (!query) return wx.showToast({ title: '请输入批次号/运单号', icon: 'none' });

    // 直接跳进地图路线流程，后台会自适应处理批次号或运单号
    this.fetchRouteData(query);
  },

  // ==================== 节点交互 ====================
  onSelectNode(e) {
    const id = e.currentTarget.dataset.id;
    const selectedNode = this.data.nodes.find(n => n.node_id === id);
    this.setData({ activeNodeId: id, displayNode: selectedNode, tempImages: [] });
    this._resolveNodeImages();
  },

  // ==================== 导航 POI 选择 ====================
  openMap() {
    const node = this.data.displayNode;
    // 【关键修复】不能用 !node.lng 判断，因为 0.0 在 JS 里是 falsy，会误杀
    const hasLat = node.lat !== null && node.lat !== undefined && node.lat !== '' && parseFloat(node.lat) !== 0;
    const hasLng = node.lng !== null && node.lng !== undefined && node.lng !== '' && parseFloat(node.lng) !== 0;
    if (!hasLat && !hasLng) {
      return wx.showToast({ title: '该站点暂无坐标数据', icon: 'none' });
    }
    if (hasLat && !hasLng) {
      return wx.showToast({ title: '该站点缺少经度(lng)，请检查后台数据', icon: 'none' });
    }
    if (!hasLat && hasLng) {
      return wx.showToast({ title: '该站点缺少纬度(lat)，请检查后台数据', icon: 'none' });
    }

    // 如果没配 Key，直接用原始坐标导航（降级）
    if (!AMAP_KEY || AMAP_KEY === 'YOUR_KEY_HERE') {
      this._navigateTo(parseFloat(node.lat), parseFloat(node.lng), node.store_name, node.address);
      return;
    }

    // 用店名 + CSV 坐标附近搜索高德 POI
    this.setData({ showNavSheet: true, navLoading: true, navResults: [] });
    const lat = parseFloat(node.lat);
    const lng = parseFloat(node.lng);
    const rawName = (node.store_name || '').replace(/[📍坐标点站]/g, '').trim();

    // 智能关键词提取：依次尝试多种搜索策略
    // 例: "粤36035店美宜佳惠州市惠城区" → ["美宜佳惠州市惠城区", "美宜佳", 地址]
    // 例: "鲸选超市（广州奥园店）" → ["鲸选超市", 地址]
    const keywords = [];
    // 策略1：去掉括号内容
    const stripped = rawName.replace(/[（(][^）)]*[）)]/g, '').replace(/粤\d+店/g, '').trim();
    if (stripped) keywords.push(stripped);
    // 策略2：只取前几个中文字（品牌名）
    const brandMatch = stripped.match(/^[\u4e00-\u9fa5]{2,6}/);
    if (brandMatch && brandMatch[0] !== stripped) keywords.push(brandMatch[0]);
    // 策略3：用地址搜
    const addr = (node.address || '').replace(/省|市|区|县|镇|街道/g, ' ').trim();
    if (addr) keywords.push(addr);

    this._searchPOIWithRetry(keywords, 0, lng, lat);
  },

  // 高德 POI 搜索（带自动重试不同关键词）
  _searchPOIWithRetry(keywords, idx, lng, lat) {
    if (idx >= keywords.length) {
      this.setData({ navResults: [], navLoading: false });
      return;
    }
    wx.request({
      url: 'https://restapi.amap.com/v3/place/around',
      data: {
        key: AMAP_KEY,
        keywords: keywords[idx],
        location: `${lng},${lat}`,
        radius: 5000,
        offset: 5,
        output: 'json'
      },
      success: (res) => {
        const body = res.data;
        if (body && body.status === '1' && body.pois && body.pois.length > 0) {
          const results = body.pois.map(poi => {
            const [pLng, pLat] = (poi.location || '').split(',').map(Number);
            const dist = poi.distance ? Number(poi.distance) : null;
            return {
              title: poi.name,
              address: poi.address || poi.cityname || '',
              lat: pLat,
              lng: pLng,
              distance: dist,
              distanceText: dist != null ? (dist < 1000 ? dist + 'm' : (dist / 1000).toFixed(1) + 'km') : '',
              city: poi.cityname || ''
            };
          });
          this.setData({ navResults: results, navLoading: false });
        } else {
          // 当前关键词没搜到，换下一个关键词重试
          this._searchPOIWithRetry(keywords, idx + 1, lng, lat);
        }
      },
      fail: () => {
        this._searchPOIWithRetry(keywords, idx + 1, lng, lat);
      }
    });
  },

  // 用户选择某个 POI 结果
  onSelectNavResult(e) {
    const idx = e.currentTarget.dataset.idx;
    const poi = this.data.navResults[idx];
    if (!poi) return;
    this.setData({ showNavSheet: false });
    this._navigateTo(poi.lat, poi.lng, poi.title, poi.address);
  },

  // 使用原始 CSV 坐标直接导航
  useOriginalNav() {
    const node = this.data.displayNode;
    this.setData({ showNavSheet: false });
    this._navigateTo(parseFloat(node.lat), parseFloat(node.lng), node.store_name, node.address);
  },

  closeNavSheet() {
    this.setData({ showNavSheet: false });
  },

  // 打开地图导航
  _navigateTo(lat, lng, name, address) {
    wx.openLocation({
      latitude: lat,
      longitude: lng,
      name: name || '目的地',
      address: address || '',
      scale: 15
    });
  },

  // ==================== 动作 1：已出发（本地状态流转，无需后端） ====================
  // 显示门店联系方式（1-3 个可选，点中即拨号）
  showContacts() {
    const node = this.data.displayNode;

    // contact_list 兼容三种来源：
    // 1) 后端直接给数组
    // 2) 后端给 contact_list_json 字符串，需解析
    // 3) 都没有，就退化成用主字段 contact_name/contact_phone 凑一个
    let list = [];
    if (Array.isArray(node.contact_list)) {
      list = node.contact_list;
    } else if (typeof node.contact_list_json === 'string' && node.contact_list_json.trim()) {
      try { list = JSON.parse(node.contact_list_json) || []; } catch (e) { list = []; }
    }
    // 过滤掉没有电话的项，避免空拨号
    list = list.filter(c => c && c.phone);
    if (list.length === 0 && node.contact_phone) {
      list = [{ name: node.contact_name || '门店联系人', phone: node.contact_phone }];
    }
    if (list.length === 0) {
      return wx.showToast({ title: '暂无联系方式', icon: 'none' });
    }

    const itemList = list.map(c => `${c.name || '联系人'} · ${c.phone}`);
    wx.showActionSheet({
      itemList,
      success: (res) => {
        const picked = list[res.tapIndex];
        if (picked) wx.makePhoneCall({ phoneNumber: picked.phone });
      }
    });
  },

  // 打开门店指引（腾讯文档链接）
  // 首选：小程序内 web-view 直接打开（需要后台已配置业务域名 docs.qq.com）
  // 兜底：web-view 打不开时允许用户复制链接去浏览器
  openGuide() {
    const node = this.data.displayNode;
    const url = node.guide_url;
    if (!url) return wx.showToast({ title: '暂无门店指引', icon: 'none' });

    wx.showActionSheet({
      itemList: ['小程序内打开', '复制链接'],
      success: (res) => {
        if (res.tapIndex === 0) {
          const title = encodeURIComponent(`${node.store_name || '门店'}指引`);
          wx.navigateTo({
            url: `/pages/webview/webview?url=${encodeURIComponent(url)}&title=${title}`,
            fail: () => {
              wx.showToast({ title: '打开失败，已复制链接', icon: 'none' });
              wx.setClipboardData({ data: url });
            }
          });
        } else if (res.tapIndex === 1) {
          wx.setClipboardData({ data: url, success: () => wx.showToast({ title: '链接已复制', icon: 'success' }) });
        }
      }
    });
  },

  // 格式化时间
  _formatTime(date) {
    const pad = n => n.toString().padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth()+1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  },

  // 抓一次实时 GPS，2.5 秒超时；失败或超时回调空串，不阻塞后续请求
  _getLocationText() {
    return new Promise((resolve) => {
      let done = false;
      const finish = (text) => { if (!done) { done = true; resolve(text); } };
      setTimeout(() => finish(''), 2500); // 兜底防定位卡死
      wx.getLocation({
        type: 'gcj02',
        isHighAccuracy: true,
        highAccuracyExpireTime: 2000,
        success: (loc) => finish(`经度:${loc.longitude.toFixed(6)} 纬度:${loc.latitude.toFixed(6)}`),
        fail: () => finish('')
      });
    });
  },

  markDepart() {
    if (this.data.isSubmitting) return;
    
    const now = this._formatTime(new Date());

    // 【阶段 1：乐观更新】立即切换 UI，让用户感觉"秒开"
    const nodes = [...this.data.nodes];
    const idx = nodes.findIndex(n => n.node_id === this.data.activeNodeId);
    if (idx !== -1) {
      nodes[idx].action_state = 'IN_TRANSIT';
      nodes[idx].departTime = now;
      this.setData({ nodes, displayNode: nodes[idx] });
    }

    this.setData({ isSubmitting: true }); 
    
    // 【阶段 2：后台静默同步】获取位置并发给后端
    wx.getLocation({
      type: 'gcj02',
      isHighAccuracy: true,
      highAccuracyExpireTime: 3000,
      success: (loc) => {
        const locationText = `经度:${loc.longitude.toFixed(6)} 纬度:${loc.latitude.toFixed(6)}`;
        
        // 发起后端同步请求 (上报离开)
        const currentNode = this.data.nodes[idx] || {};
        wx.request({
          url: `${BASE_URL}/api/mini/logistics/traces`,
          method: 'POST',
          header: this._buildHeader('application/json'),
          data: {
            biz_type: 'waybill',
            waybill_no: this._currentBizWaybillNo(currentNode),
            trace_type: 'leave', // 后端识别为"离开/出发"
            route_sequence: currentNode.stop_seq, // 关键：告诉后端这是哪一站的 trace
            location_text: locationText
          },
          success: (res) => {
            const body = res.data;
            if (body && body.ok) {
              console.log('[持久化] 出发状态同步成功');
              // 更新位置描述
              const updatedNodes = [...this.data.nodes];
              if (idx !== -1) { updatedNodes[idx].departLocation = locationText; this.setData({ nodes: updatedNodes }); }
            }
          },
          complete: () => { 
            this.setData({ isSubmitting: false }); 
            // 同步本地备忘录
            this._syncProgressCache(this.data.activeNodeId, 'IN_TRANSIT');
          }
        });
      },
      fail: () => {
        // 定位虽失败，但之前的“乐观更新”保留时间戳，仅标记位置失败
        const updatedNodes = [...this.data.nodes];
        if (idx !== -1) { 
          updatedNodes[idx].departLocation = "定位失败"; 
          this.setData({ nodes: updatedNodes }); 
        }
        this.setData({ isSubmitting: false });
        // 同步本地备忘录
        this._syncProgressCache(this.data.activeNodeId, 'IN_TRANSIT');
      }
    });
  },

  // ==================== 动作 2：已到达 → 真实调用后端创建留痕事件 ====================
  markArrive() {
    if (this.data.isSubmitting) return; 

    // 【乐观更新】直接切到待拍照状态
    const oldActionState = this.data.displayNode.action_state;
    this.updateCurrentActionState('WAIT_UPLOAD');
    
    this.setData({ isSubmitting: true });
    // 不再使用阻塞式的 wx.showLoading，仅在后台静默上报
    
    const arriveNode = this.data.nodes.find(n => n.node_id === this.data.activeNodeId) || {};
    this._getLocationText().then((locationText) => wx.request({
      url: `${BASE_URL}/api/mini/logistics/traces`,
      method: 'POST',
      header: this._buildHeader('application/json'),
      data: {
        biz_type: 'waybill',
        waybill_no: this._currentBizWaybillNo(arriveNode),
        trace_type: 'arrive',
        route_sequence: arriveNode.stop_seq,
        location_text: locationText
      },
      success: (res) => {
        const body = res.data;
        if (body && body.ok) {
          console.log('[持久化] 到达状态同步成功，定位:', locationText || '(无)');
        } else {
          // 业务失败，回滚
          this.updateCurrentActionState(oldActionState);
          wx.showToast({ title: body.message || '上报失败，已回滚', icon: 'none' });
        }
      },
      fail: () => {
        // 网络失败，回滚
        this.updateCurrentActionState(oldActionState);
        wx.showToast({ title: '网络异常，状态已回滚', icon: 'none' });
      },
      complete: () => {
        this.setData({ isSubmitting: false });
        // 同步到本地进度缓存
        this._syncProgressCache(this.data.activeNodeId, 'WAIT_UPLOAD');
      }
    }));
  },

  _syncProgressCache(nodeId, actionState, stopStatus, extra = {}) {
    const waybillNo = this.data.waybill_no;
    if (!waybillNo) return;
    const key = `progress_${waybillNo}`;
    const cache = wx.getStorageSync(key) || {};
    const definitiveNodeId = nodeId + '_driver';

    cache[definitiveNodeId] = {
      ...cache[definitiveNodeId],
      action_state: actionState,
      status: stopStatus || cache[definitiveNodeId]?.status
    };

    // 注入操作时间戳
    const now = this._formatTime(new Date());
    if (actionState === 'IN_TRANSIT') cache[definitiveNodeId].departTime = now;
    if (actionState === 'WAIT_UPLOAD') cache[definitiveNodeId].arriveTime = now;
    if (stopStatus === 'COMPLETED') cache[definitiveNodeId].status = 'COMPLETED';

    // 额外字段：本地路径/远程 URL/凭证号/拍照时间，用于 re-query 恢复已完成节点
    if (extra.displayImage) cache[definitiveNodeId].displayImage = extra.displayImage;
    if (extra.remoteImageUrl) cache[definitiveNodeId].remoteImageUrl = extra.remoteImageUrl;
    if (extra.image_access_key) cache[definitiveNodeId].image_access_key = extra.image_access_key;
    if (extra.photoTime) cache[definitiveNodeId].photoTime = extra.photoTime;
    // 多图字段（新版）
    if (Array.isArray(extra.displayImages)) cache[definitiveNodeId].displayImages = extra.displayImages;
    if (Array.isArray(extra.remoteImageUrls)) cache[definitiveNodeId].remoteImageUrls = extra.remoteImageUrls;
    if (Array.isArray(extra.imageAccessKeys)) cache[definitiveNodeId].imageAccessKeys = extra.imageAccessKeys;

    wx.setStorageSync(key, cache);
  },

  // 辅助函数：更新当前节点的子状态
  updateCurrentActionState(newState) {
    const currentNodes = [...this.data.nodes];
    const currentIndex = currentNodes.findIndex(n => n.node_id === this.data.activeNodeId);
    if (currentIndex !== -1) {
      currentNodes[currentIndex].action_state = newState;
      
      // 同步到本地备忘录
      this._syncProgressCache(currentNodes[currentIndex].node_id, newState, currentNodes[currentIndex].status);
      
      this.setData({ nodes: currentNodes, displayNode: currentNodes[currentIndex] });
    }
  },

  // 预览当前待上传的本地图片（左右滑动）
  previewTempImages(e) {
    const list = (this.data.tempImages || []).map(img => img.path);
    if (!list.length) return;
    const idx = Number(e.currentTarget.dataset.idx || 0);
    wx.previewImage({ urls: list, current: list[idx] });
  },

  // 删除某张待上传图片
  onDeleteTempImage(e) {
    const idx = Number(e.currentTarget.dataset.idx);
    const list = [...(this.data.tempImages || [])];
    list.splice(idx, 1);
    this.setData({ tempImages: list });
  },

  // 预览已完成站点的签收图集 — 先下载到本地再预览, 避免转圈
  previewCompletedImage(e) {
    const node = this.data.displayNode;
    if (!node) return;
    const idx = Number((e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.idx) || 0);
    const srcUrls = (Array.isArray(node._serverUrls) && node._serverUrls.length)
      ? node._serverUrls
      : this._collectCompletedUrls(node).filter(u => u && (u.startsWith('http://') || u.startsWith('https://')));
    const cachedUrls = this._collectCompletedUrls(node);
    const hasHttp = cachedUrls.some(u => u && (u.startsWith('http://') || u.startsWith('https://')));
    if (!hasHttp && cachedUrls.length) {
      wx.previewImage({ urls: cachedUrls, current: cachedUrls[idx] || cachedUrls[0] });
      return;
    }
    if (!srcUrls.length) {
      wx.showToast({ title: '该站点暂无签收照片', icon: 'none' });
      return;
    }
    wx.showLoading({ title: '加载中...', mask: true });
    Promise.all(srcUrls.map(u => this._downloadServerImage(u))).then(paths => {
      wx.hideLoading();
      const valid = paths.filter(Boolean);
      if (!valid.length) { wx.showToast({ title: '图片加载失败', icon: 'none' }); return; }
      wx.previewImage({ urls: valid, current: valid[Math.min(idx, valid.length - 1)] });
    }).catch(() => { wx.hideLoading(); wx.showToast({ title: '加载失败, 请重试', icon: 'none' }); });
  },

  // 收集某节点所有可预览的图片 URL（多图优先，单图兜底）
  _collectCompletedUrls(node) {
    if (!node) return [];
    if (Array.isArray(node.displayImages) && node.displayImages.length) {
      return node.displayImages.slice();
    }
    // 旧数据兼容：单图字段
    const fallback = node.displayImage
      || node.remoteImageUrl
      || (node.image_access_key && `${BASE_URL}/logistics_trace/evidence-images/${node.image_access_key}`);
    return fallback ? [fallback] : [];
  },

  // 选择签收照片：单次最多选 MAX_PHOTOS - 已有数
  onUploadImage() {
    const current = (this.data.tempImages || []).slice();
    const remaining = this.data.MAX_PHOTOS - current.length;
    if (remaining <= 0) {
      return wx.showToast({ title: `最多上传 ${this.data.MAX_PHOTOS} 张`, icon: 'none' });
    }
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
            // 平衡压缩：调整到 80% 质量，确保文字和细节清晰，同时文件大小仍比原图缩减约 80-90%
            const compressedRes = await new Promise((resolve, reject) => {
              wx.compressImage({
                src: f.tempFilePath,
                quality: 95,
                success: (r) => resolve(r),
                fail: () => resolve({ tempFilePath: f.tempFilePath }) // 兜底返回原图
              });
            });
            newPhotos.push({ path: compressedRes.tempFilePath });
          } catch (error) {
            newPhotos.push({ path: f.tempFilePath });
          }
        }
        wx.hideLoading();
        this.setData({ tempImages: current.concat(newPhotos).slice(0, this.data.MAX_PHOTOS) });
      }
    });
  },

  // ==================== 动作 3：上传留痕打卡 → 真实三步链式调用 ====================
  // 第一步：创建签收留痕事件 → 第二步：创建证据对象 → 第三步：循环上传 N 张图片到同一证据
  submitPhoto() {
    const tempImages = this.data.tempImages || [];
    if (!tempImages.length) return wx.showToast({ title: '请先拍摄照片', icon: 'error' });
    if (this.data.isSubmitting) return;

    this.setData({ isSubmitting: true });
    wx.showLoading({ title: '定位中...', mask: true });

    const signNode = this.data.nodes.find(n => n.node_id === this.data.activeNodeId) || {};

    this._getLocationText().then(async (locationText) => {
      wx.showLoading({ title: '①/③ 留痕(多单分发)', mask: true });

      // ===== 第一步：多运单留痕下发 =====
      // 如果司机处于合并站点，就取出刚刚去重收集的这几个不同运单号，分别帮他请求签收，免得其余运单卡死
      const waybillsToSign = signNode._merged_waybills || [this._currentBizWaybillNo(signNode)];
      const traceIds = [];

      for (let wb of waybillsToSign) {
        try {
          const res1 = await new Promise((resolve) => {
            wx.request({
              url: `${BASE_URL}/api/mini/logistics/traces`,
              method: 'POST',
              header: this._buildHeader('application/json'),
              data: {
                biz_type: 'waybill',
                waybill_no: wb,
                trace_type: 'sign',
                route_sequence: signNode.stop_seq,
                location_text: locationText
              },
              success: resolve,
              fail: () => resolve(null)
            });
          });
          if (res1 && res1.data && res1.data.ok) {
            traceIds.push(res1.data.data.trace_event_id);
          }
        } catch (e) { console.error('合并请求部分异常', e); }
      }

      if (traceIds.length === 0) {
        this._submitFail('多单分发或网络异常导致创建失败');
        return;
      }

      // 我们取其中成功建好的第一个 traceEventId 去绑照片证据（Odoo后端只需主挂载点即可）
      const mainTraceId = traceIds[0];
      this._uploadPhotoWithNewEvidence(mainTraceId, tempImages);
    });
  },

  // 每张图独立新建 1 条 evidence 再上传 1 张图，共享同一 traceEventId
  // 重构后：通过 utils/imageUploader 走 capability-driven 上传，行为不变
  _uploadPhotoWithNewEvidence(traceEventId, tempImages) {
    const total = tempImages.length;
    return uploadPhotos({
      traceEventId,
      filePaths: tempImages.map(img => img.path),
      getHeader: this._buildHeader.bind(this),
      onProgress: (i, n) => wx.showLoading({ title: `上传照片 (${i}/${n})`, mask: true }),
      uploadRole: 'driver'
    }).then((results) => {
      wx.hideLoading();
      wx.showToast({ title: `已上传 ${total} 张照片`, icon: 'success' });
      const previewUrls = results.map(r => r.preview_url || '');
      const accessKeys = results.map(r => r.image_access_key || '');
      const localPaths = tempImages.map(img => img.path);
      const now = this._formatTime(new Date());
      this.unlockNextNode(accessKeys, previewUrls, localPaths, now);
      // 【关键修复】打卡成功后，必须彻底清空内存中的临时照片数组，防止“串流”到下一个单子
      this.setData({
        isSubmitting: false,
        tempImages: []
      });
    }).catch((err) => {
      this._submitFail((err && err.message) || '上传失败');
    });
  },

  // ==================== 重新上传：已完成站点更正签收照片 ====================
  onReuploadPhoto() {
    const node = this.data.nodes.find(n => n.node_id === this.data.activeNodeId);
    if (!node) return;
    wx.showModal({
      title: '确认重新上传',
      content: `将删除 [${node.store_name}] 的旧签收记录并重新拍照上传，是否继续？`,
      confirmText: '确认重拍',
      confirmColor: '#ff6a00',
      success: (res) => {
        if (!res.confirm) return;
        this.setData({ isSubmitting: true });
        wx.showLoading({ title: '清除旧记录...', mask: true });

        // 调用后端删除旧签收证据
        wx.request({
          url: `${BASE_URL}/api/mini/logistics/waybills/${this._currentBizWaybillNo(node)}/stops/${node.stop_seq}/evidences`,
          method: 'DELETE',
          header: this._buildHeader('application/json'),
          success: (res) => {
            wx.hideLoading();
            const body = res.data;
            console.log('[重传] 旧证据清除:', body);

            // 回退节点到 WAIT_UPLOAD 状态
            const nodes = [...this.data.nodes];
            const idx = nodes.findIndex(n => n.node_id === this.data.activeNodeId);
            if (idx !== -1) {
              nodes[idx].status = 'CURRENT';
              nodes[idx].action_state = 'WAIT_UPLOAD';
              nodes[idx].displayImages = [];
              nodes[idx].displayImage = '';
              nodes[idx].imageAccessKeys = [];
              nodes[idx].image_access_key = '';
              nodes[idx].photoTime = '';
              this.setData({
                nodes,
                displayNode: nodes[idx],
                tempImages: [],
                isSubmitting: false
              });
              // 清除本地缓存里的旧数据
              this._syncProgressCache(node.node_id, 'WAIT_UPLOAD', 'CURRENT', {
                displayImages: [], remoteImageUrls: [], imageAccessKeys: [],
                displayImage: '', remoteImageUrl: '', image_access_key: '', photoTime: ''
              });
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

  // 上传失败统一处理
  _submitFail(msg) {
    wx.hideLoading();
    wx.showToast({ title: msg || '操作失败', icon: 'none' });
    this.setData({ isSubmitting: false });
  },

  // 上传成功后：解锁下一个节点；支持多张证据图
  unlockNextNode(accessKeys, previewUrls, localPaths, photoTime) {
    const currentNodes = [...this.data.nodes];
    const currentIndex = currentNodes.findIndex(n => n.node_id === this.data.activeNodeId);
    if (currentIndex === -1) return;

    const keys = Array.isArray(accessKeys) ? accessKeys : [accessKeys].filter(Boolean);
    const previews = Array.isArray(previewUrls) ? previewUrls : [previewUrls].filter(Boolean);
    const locals = Array.isArray(localPaths) ? localPaths : [localPaths].filter(Boolean);

    // 展示策略：优先本地 wxfile 路径（同会话 100% 可渲染），其次远程 preview_url，再次凭证号拼 URL
    const displayImages = locals.map((p, i) => p || previews[i] || (keys[i] ? `${BASE_URL}/logistics_trace/evidence-images/${keys[i]}` : ''))
                                .filter(Boolean);

    currentNodes[currentIndex].status = 'COMPLETED';
    currentNodes[currentIndex].action_state = 'COMPLETED';
    currentNodes[currentIndex].displayImages = displayImages;
    currentNodes[currentIndex].remoteImageUrls = previews;
    currentNodes[currentIndex].imageAccessKeys = keys;
    // 兼容老字段（单图 UI/缓存读取）
    currentNodes[currentIndex].displayImage = displayImages[0] || '';
    currentNodes[currentIndex].remoteImageUrl = previews[0] || '';
    currentNodes[currentIndex].image_access_key = keys[0] || '';
    currentNodes[currentIndex].photoTime = photoTime;

    const finishedNode = currentNodes[currentIndex];
    const cacheExtra = {
      displayImages: finishedNode.displayImages,
      remoteImageUrls: finishedNode.remoteImageUrls,
      imageAccessKeys: finishedNode.imageAccessKeys,
      displayImage: finishedNode.displayImage,
      remoteImageUrl: finishedNode.remoteImageUrl,
      image_access_key: finishedNode.image_access_key,
      photoTime: finishedNode.photoTime
    };

    if (currentIndex + 1 < currentNodes.length) {
      currentNodes[currentIndex + 1].status = 'CURRENT';
      currentNodes[currentIndex + 1].action_state = 'WAIT_DEPART';
      this._syncProgressCache(finishedNode.node_id, 'COMPLETED', 'COMPLETED', cacheExtra);
      this.setData({
        nodes: currentNodes,
        activeNodeId: currentNodes[currentIndex + 1].node_id,
        displayNode: currentNodes[currentIndex + 1],
        tempImages: [],
        isAllDone: false
      });
    } else {
      this._syncProgressCache(finishedNode.node_id, 'COMPLETED', 'COMPLETED', cacheExtra);
      this.setData({
        nodes: currentNodes,
        displayNode: currentNodes[currentIndex],
        tempImages: [],
        isAllDone: true
      });
      wx.showModal({ title: '配送任务已完成', content: '全部站点已送达归档，接下来请回仓完成交接。', showCancel: false, confirmText: '去回仓' });
    }
  },

  // ==================== 【D5 新增】回仓交接独立流程 ====================
  
  // 持久化回仓进度
  // 从 "经度:113.810900 纬度:23.260930" 拆成两行
  _splitGps(gpsStr) {
    if (!gpsStr) return { lng: '', lat: '' };
    const lngMatch = gpsStr.match(/经度[:：]\s*[\d.]+/);
    const latMatch = gpsStr.match(/纬度[:：]\s*[\d.]+/);
    return { lng: lngMatch ? lngMatch[0] : '', lat: latMatch ? latMatch[0] : '' };
  },

  _syncReturnCache() {
    const waybillNo = this.data.waybill_no;
    if (!waybillNo) return;
    wx.setStorageSync(`return_${waybillNo}`, {
      stage: this.data.returnStage,
      time: this.data.returnTime,
      gps: this.data.returnGps,
      gpsLng: this.data.returnGpsLng,
      gpsLat: this.data.returnGpsLat,
      trace_id: this.data.returnTraceId,
      photoPath: this.data.returnPhotoPath,
      photoPreview: this.data.returnPhotoPreview,
      photoTime: this.data.returnPhotoTime
    });
  },

  // 1. 确认到达仓库：获取 GPS 并上报
  onConfirmReturn() {
    if (this.data.isSubmitting) return;
    this.setData({ isSubmitting: true });
    wx.showLoading({ title: '确认到达中...', mask: true });

    wx.getLocation({
      type: 'gcj02',
      isHighAccuracy: true,
      success: (loc) => {
        const locationText = `经度:${loc.longitude.toFixed(6)} 纬度:${loc.latitude.toFixed(6)}`;
        const now = this._formatTime(new Date());

        const isBatch = /^[LP]C/i.test(this.data.waybill_no);
        const reqData = {
          biz_type: isBatch ? 'batch' : 'waybill',
          trace_type: 'arrive',
          location_text: locationText,
          remark: '回仓交接'
        };
        if (isBatch) {
          reqData.batch_no = this.data.waybill_no;
        } else {
          reqData.waybill_no = this.data.waybill_no;
        }

        // 向后端上报回仓留痕
        wx.request({
          url: `${BASE_URL}/api/mini/logistics/traces`,
          method: 'POST',
          header: this._buildHeader('application/json'),
          data: reqData,
          success: (res) => {
            const body = res.data;
            if (body && body.ok) {
              wx.showToast({ title: '到达仓库已确认', icon: 'success' });
              this.setData({
                returnStage: 'gps_done',
                returnGps: locationText,
                returnGpsLng: `经度:${loc.longitude.toFixed(6)}`,
                returnGpsLat: `纬度:${loc.latitude.toFixed(6)}`,
                returnTime: now,
                returnTraceId: body.data.trace_event_id
              });
              this._syncReturnCache();
            } else {
              wx.showToast({ title: body.message || '确认失败', icon: 'none' });
            }
          },
          complete: () => { this.setData({ isSubmitting: false }); }
        });
      },
      fail: () => {
        this.setData({ isSubmitting: false });
        wx.showToast({ title: '定位失败，请确保 GPS 已开启', icon: 'none' });
      }
    });
  },

  // 2. 拍摄交接照片
  onTakeReturnPhoto() {
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['camera'],
      success: (res) => {
        this.setData({
          returnPhotoPath: res.tempFiles[0].tempFilePath,
          returnStage: 'photo_ready'
        });
        this._syncReturnCache();
      }
    });
  },

  // 3. 提交交接照片（复用签收的三步逻辑，但指向回仓 traceId）
  // 重构后：通过 utils/imageUploader 走 capability-driven 上传
  onSubmitReturnPhoto() {
    if (this.data.isSubmitting) return;
    if (!this.data.returnPhotoPath) return;

    this.setData({ isSubmitting: true });
    wx.showLoading({ title: '同步交接凭证...', mask: true });

    uploadOnePhoto({
      traceEventId: this.data.returnTraceId,
      filePath: this.data.returnPhotoPath,
      getHeader: this._buildHeader.bind(this),
      uploadRole: 'driver'
    }).then((result) => {
      wx.hideLoading();
      const now = this._formatTime(new Date());
      wx.showToast({ title: '交接完成', icon: 'success' });
      this.setData({
        returnStage: 'completed',
        returnPhotoPreview: result.preview_url,
        returnPhotoTime: now,
        isSubmitting: false
      });
      this._syncReturnCache();
    }).catch((err) => {
      wx.hideLoading();
      wx.showToast({ title: (err && err.message) || '同步失败', icon: 'none' });
      this.setData({ isSubmitting: false });
    });
  },

  // 预览回仓本地图片
  previewReturnPhotoLocal() {
    if (this.data.returnPhotoPath) {
      wx.previewImage({ urls: [this.data.returnPhotoPath] });
    }
  },

  // 预览回仓图片（本地优先，服务端兜底）
  previewReturnPhotoServer() {
    const url = this.data.returnPhotoPath || this.data.returnPhotoPreview;
    if (url) wx.previewImage({ urls: [url] });
  }
});
