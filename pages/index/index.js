// pages/index/index.js
// ==================== 服务器配置 ====================
const BASE_URL = 'http://8.166.131.218';
const DB_NAME  = 'odoo_logistics_prod';
const LOGIN_EMAIL    = 'feat_admin_0413@example.com';
const LOGIN_PASSWORD = 'Temp123456';

// 高德地图 POI 搜索（免费 5000 次/天）
// 申请地址：https://lbs.amap.com → 控制台 → 应用管理 → 创建应用 → 添加 Key → 服务平台选「Web服务」
const AMAP_KEY = '524666419272fbd772c2ba6391f15188';

Page({
  data: {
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

  onLoad() {
    const historyList = wx.getStorageSync('search_history') || [];
    this.setData({ historyList });
    this._loginOdoo(); // 启动时自动登录后端
    this._fetchDriverLocation(true); // 静默获取司机当前位置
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

  // ==================== 图片下载（解决跨设备不可见问题） ====================
  // 小程序 <image> 标签不带登录 Cookie，服务器图片直接 src 会返回登录页白屏。
  // 用 wx.downloadFile 带 Cookie 下载到本地临时路径，再给 <image> 显示。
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

  // 批量下载当前展示节点的服务器图片，替换为本地路径后刷新 UI
  _resolveNodeImages() {
    const node = this.data.displayNode;
    if (!node || !Array.isArray(node.displayImages) || !node.displayImages.length) return;
    // 只处理 http 开头的服务器 URL（wxfile:// 本地路径不需要下载）
    const hasServerUrl = node.displayImages.some(u => u && u.startsWith('http'));
    if (!hasServerUrl) return;

    Promise.all(node.displayImages.map(u => this._downloadServerImage(u))).then(localPaths => {
      // 检查用户是否还在看同一个节点
      if (this.data.activeNodeId !== node.node_id) return;
      const nodes = [...this.data.nodes];
      const idx = nodes.findIndex(n => n.node_id === node.node_id);
      if (idx === -1) return;
      nodes[idx].displayImages = localPaths;
      nodes[idx].displayImage = localPaths[0] || '';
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
      width: 36,
      height: 36,
      iconPath: '', // 不用图片，用 callout + label
      label: {
        content: '我',
        color: '#ffffff',
        fontSize: 12,
        anchorX: -8,
        anchorY: -14,
        borderRadius: 14,
        bgColor: '#1989fa',
        padding: 6,
        textAlign: 'center'
      },
      callout: {
        content: '📍 司机当前位置',
        display: 'ALWAYS',
        fontSize: 11,
        borderRadius: 4,
        padding: 4,
        color: '#ffffff',
        bgColor: '#1989fa',
        borderColor: '#1989fa',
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
        from: (validStops[i].store_name || '').slice(0, 8),
        to: (validStops[i + 1].store_name || '').slice(0, 8),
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
    // 先把登录态等待抽成 Promise，保证 showLoading/hideLoading 严格一一对应
    this._ensureLoggedIn()
      .then(() => this._doFetchRoute(waybillNo))
      .catch((msg) => {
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

  _doFetchRoute(waybillNo) {
    wx.showLoading({ title: '正在同步货单...', mask: true });
    wx.request({
      url: `${BASE_URL}/api/mini/logistics/waybills/${waybillNo}/stops`,
      method: 'GET',
      header: this._buildHeader(),
      timeout: 10000, // 10 秒硬超时，避免无限转圈
      success: (res) => {
        wx.hideLoading(); // 成功到达网络层即释放遮罩，modal/toast 不会被 mask 挡住
        const body = res.data;
        const statusCode = res.statusCode;

        if (body && body.ok && body.data) {
          const cachedProgress = wx.getStorageSync(`progress_${waybillNo}`) || {};
          this.processBackendData(body.data, cachedProgress);
          this._pushHistory(waybillNo);
        } else if (statusCode === 404) {
          // 后端 /stops 查的是"运单站点表 waybill_stop"，而不是"留痕事件 trace_event"。
          // 两张表完全独立，光在 Trace Events 里建留痕事件不会让这里出结果。
          wx.showModal({
            title: `运单 ${waybillNo} 未找到站点`,
            content: '后端站点主数据表 (waybill_stop) 中没有该运单。\n\n请先在 Odoo 的【Waybill Stops】菜单里为该运单创建站点（店名/地址/坐标/联系人），或通过 POST /api/mini/logistics/waybills/<no>/stops 批量导入后再查询。',
            showCancel: false,
            confirmText: '知道了'
          });
        } else if (statusCode === 401 || statusCode === 403) {
          this.setData({ isLoggedIn: false });
          this._sessionId = '';
          this._loginOdoo();
          wx.showToast({ title: '登录已失效，请重试', icon: 'none' });
        } else {
          const msg = (body && body.message) ? body.message : `获取失败 (${statusCode || '未知'})`;
          wx.showToast({ title: msg, icon: 'none' });
        }
      },
      fail: (err) => {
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
    const rawStopsAll = data.stops || [];

    // 0. 【幽灵站过滤】后端 /stops 当前会把 trace_events 里带 GPS 的事件
    // （出发/到达/签收的定位文本）误当成"新站点"吐回，名字形如
    // "经度:113.810900 纬度:23.260930"。这类不是真实门店，直接剔除，
    // 等调度模块补好 waybill_stops 主数据表后此段可删。
    const PHANTOM_NAME_REGEX = /^\s*(经度|纬度|坐标点站|lng|lat)/i;
    const rawStops = rawStopsAll.filter(stop => {
      const name = (stop.store_name || '').trim();
      if (!name) return false;
      return !PHANTOM_NAME_REGEX.test(name);
    });

    // 1. 【地理围栏判重】合并 100 米以内的相近站点（解决影子站点问题）
    const cleanStops = [];
    const EPSILON = 0.001; // 经纬度差 0.001 约 100-110 米

    rawStops.forEach(newStop => {
      const isDuplicate = cleanStops.some(existing => {
        const dLat = Math.abs(parseFloat(existing.lat) - parseFloat(newStop.lat));
        const dLng = Math.abs(parseFloat(existing.lng) - parseFloat(newStop.lng));
        const sameName = (existing.store_name || '').trim() === (newStop.store_name || '').trim();
        // 如果经纬度极近，或者名字完全一样，则判定为同一个站
        return (dLat < EPSILON && dLng < EPSILON) || sameName;
      });
      if (!isDuplicate) cleanStops.push(newStop);
    });

    // 2. 基础映射：映射到小程序内部状态
    let processStops = cleanStops.map((stop, idx) => {
      let status = 'PENDING';
      let action_state = 'WAIT_DEPART';

      const backendStatus = String(stop.status).toUpperCase();
      const nodeCache = (cachedProgress && cachedProgress[stop.node_id || idx]) || {};

      if (backendStatus === 'COMPLETED' || stop.status === 'signed' || backendStatus === 'SIGNED' || nodeCache.status === 'COMPLETED') {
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
        action_state = nodeCache.action_state || 'WAIT_DEPART';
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
          displayName = `📍 坐标点站 (${idx + 1})`; 
        }
      }

      // 图片恢复策略：优先后端返回 → 本地缓存 → 凭证拼接
      // 后端 /stops 现在会返回 evidence_images 数组，所有人都能拿到
      let restoredImages = [];
      const serverImages = Array.isArray(stop.evidence_images) ? stop.evidence_images : [];
      if (serverImages.length) {
        // 后端提供了图片信息；preview_url 可能是相对路径，需补全域名
        restoredImages = serverImages.map(img => {
          let url = img.preview_url || '';
          if (url && url.startsWith('/')) url = BASE_URL + url;
          return url || `${BASE_URL}/logistics_trace/evidence-images/${img.image_access_key}`;
        }).filter(Boolean);
      }
      // 本地缓存叠加（可能有 wxfile:// 路径，同会话更快显示）
      if (!restoredImages.length) {
        if (Array.isArray(nodeCache.displayImages) && nodeCache.displayImages.length) {
          restoredImages = nodeCache.displayImages.slice();
        } else if (Array.isArray(nodeCache.remoteImageUrls) && nodeCache.remoteImageUrls.length) {
          restoredImages = nodeCache.remoteImageUrls.slice();
        } else if (Array.isArray(nodeCache.imageAccessKeys) && nodeCache.imageAccessKeys.length) {
          restoredImages = nodeCache.imageAccessKeys.map(k => `${BASE_URL}/logistics_trace/evidence-images/${k}`);
        } else {
          const single = nodeCache.displayImage || nodeCache.remoteImageUrl
            || (nodeCache.image_access_key ? `${BASE_URL}/logistics_trace/evidence-images/${nodeCache.image_access_key}` : '');
          if (single) restoredImages = [single];
        }
      }
      // 提取 access_keys 用于缓存和凭证显示
      const serverKeys = serverImages.map(img => img.image_access_key).filter(Boolean);

      return {
        ...stop,
        store_name: displayName,
        status,
        action_state,
        displayImages: restoredImages,
        displayImage: restoredImages[0] || '',
        remoteImageUrls: nodeCache.remoteImageUrls || [],
        remoteImageUrl: nodeCache.remoteImageUrl || '',
        imageAccessKeys: serverKeys.length ? serverKeys : (nodeCache.imageAccessKeys || []),
        image_access_key: (serverKeys[0] || nodeCache.image_access_key || ''),
        photoTime: nodeCache.photoTime || '',
        departTime: nodeCache.departTime || '',
        arriveTime: nodeCache.arriveTime || '',
        evidence_images: serverImages,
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
            returnPhotoTime: returnCache.photoTime || ''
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
    // 直接传值给 fetchRouteData，避免 setData 异步导致 onSearch 读到旧值
    this.setData({ searchWaybillNo: waybill });
    this.fetchRouteData(waybill);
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

  // 原有 onSearch 逻辑修改，调用真实 fetch
  onSearch() {
    const query = this.data.searchWaybillNo.trim();
    if (!query) return wx.showToast({ title: '请输入运单号', icon: 'none' });

    // 不再在此处提前写入历史记录，改由 fetchRouteData 成功回调后再写入，避免错误单号污染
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
    if (!node.lat || !node.lng) {
      return wx.showToast({ title: '该站点暂无坐标数据', icon: 'none' });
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
      itemList: ['📱 小程序内打开', '📋 复制链接'],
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
            waybill_no: this.data.waybill_no,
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
        waybill_no: this.data.waybill_no,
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

  // 【新】内部进度备忘录同步函数
  _syncProgressCache(nodeId, actionState, stopStatus, extra = {}) {
    const waybillNo = this.data.waybill_no;
    if (!waybillNo) return;
    const key = `progress_${waybillNo}`;
    const cache = wx.getStorageSync(key) || {};

    cache[nodeId] = {
      ...cache[nodeId],
      action_state: actionState,
      status: stopStatus || cache[nodeId]?.status
    };

    // 注入操作时间戳
    const now = this._formatTime(new Date());
    if (actionState === 'IN_TRANSIT') cache[nodeId].departTime = now;
    if (actionState === 'WAIT_UPLOAD') cache[nodeId].arriveTime = now;
    if (stopStatus === 'COMPLETED') cache[nodeId].status = 'COMPLETED';

    // 额外字段：本地路径/远程 URL/凭证号/拍照时间，用于 re-query 恢复已完成节点
    if (extra.displayImage) cache[nodeId].displayImage = extra.displayImage;
    if (extra.remoteImageUrl) cache[nodeId].remoteImageUrl = extra.remoteImageUrl;
    if (extra.image_access_key) cache[nodeId].image_access_key = extra.image_access_key;
    if (extra.photoTime) cache[nodeId].photoTime = extra.photoTime;
    // 多图字段（新版）
    if (Array.isArray(extra.displayImages)) cache[nodeId].displayImages = extra.displayImages;
    if (Array.isArray(extra.remoteImageUrls)) cache[nodeId].remoteImageUrls = extra.remoteImageUrls;
    if (Array.isArray(extra.imageAccessKeys)) cache[nodeId].imageAccessKeys = extra.imageAccessKeys;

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

  // 预览已完成站点的签收图集（支持多张）
  previewCompletedImage(e) {
    const node = this.data.displayNode;
    if (!node) return;
    const urls = this._collectCompletedUrls(node);
    if (!urls.length) {
      wx.showToast({ title: '该站点暂无签收照片', icon: 'none' });
      return;
    }
    const idx = Number((e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.idx) || 0);
    wx.previewImage({ urls, current: urls[idx] || urls[0] });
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
      sizeType: ['compressed'],
      success: (res) => {
        const added = (res.tempFiles || []).map(f => ({ path: f.tempFilePath }));
        this.setData({ tempImages: current.concat(added).slice(0, this.data.MAX_PHOTOS) });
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

    this._getLocationText().then((locationText) => {
    wx.showLoading({ title: '①/③ 核销留痕中', mask: true });

    // ===== 第一步：创建签收留痕事件 =====
    wx.request({
      url: `${BASE_URL}/api/mini/logistics/traces`,
      method: 'POST',
      header: this._buildHeader('application/json'),
      data: {
        biz_type: 'waybill',
        waybill_no: this.data.waybill_no,
        trace_type: 'sign',
        route_sequence: signNode.stop_seq,
        location_text: locationText
      },
      success: (res1) => {
        const body1 = res1.data;
        if (!body1 || !body1.ok) {
          this._submitFail(body1 ? body1.message : '创建留痕失败');
          return;
        }
        const traceEventId = body1.data.trace_event_id;
        // 每张图独立新建一条 evidence，共享同一 traceEventId
        // evidence 模型只能存 1 张图，复用同一 evidence 会相互覆盖
        this._uploadPhotoWithNewEvidence(traceEventId, tempImages, 0, [], []);
      },
      fail: () => this._submitFail('创建留痕网络异常')
    });
    });
  },

  // 每张图独立新建 1 条 evidence 再上传 1 张图，共享同一 traceEventId
  _uploadPhotoWithNewEvidence(traceEventId, tempImages, index, previewUrls, accessKeys) {
    const total = tempImages.length;
    if (index >= total) {
      wx.hideLoading();
      wx.showToast({ title: `已上传 ${total} 张照片`, icon: 'success' });
      const now = this._formatTime(new Date());
      const localPaths = tempImages.map(img => img.path);
      this.unlockNextNode(accessKeys, previewUrls, localPaths, now);
      this.setData({ isSubmitting: false });
      return;
    }

    wx.showLoading({ title: `②/③ 生成证据 (${index + 1}/${total})`, mask: true });
    wx.request({
      url: `${BASE_URL}/api/mini/logistics/evidences`,
      method: 'POST',
      header: this._buildHeader('application/json'),
      data: { trace_id: traceEventId, evidence_type: 'image' },
      success: (res2) => {
        const body2 = res2.data;
        if (!body2 || !body2.ok) {
          this._submitFail(body2 ? body2.message : `第 ${index + 1} 张证据创建失败`);
          return;
        }
        const evidenceId = body2.data.evidence_id;

        wx.showLoading({ title: `③/③ 上传照片 (${index + 1}/${total})`, mask: true });
        wx.uploadFile({
          url: `${BASE_URL}/api/mini/logistics/evidences/${evidenceId}/images`,
          filePath: tempImages[index].path,
          name: 'file',
          header: this._buildHeader(),
          success: (res3) => {
            let body;
            try { body = JSON.parse(res3.data); } catch(e) { body = null; }
            if (!body || !body.ok) {
              this._submitFail(body ? body.message : `第 ${index + 1} 张上传失败`);
              return;
            }
            previewUrls.push(body.data.preview_url || '');
            accessKeys.push(body.data.image_access_key || '');
            this._uploadPhotoWithNewEvidence(traceEventId, tempImages, index + 1, previewUrls, accessKeys);
          },
          fail: () => this._submitFail(`第 ${index + 1} 张网络异常`)
        });
      },
      fail: () => this._submitFail(`第 ${index + 1} 张证据网络异常`)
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
          url: `${BASE_URL}/api/mini/logistics/waybills/${this.data.waybill_no}/stops/${node.stop_seq}/evidences`,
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

        // 向后端上报回仓留痕
        // 后端 trace_type 枚举无 'return'，用 'arrive' + remark 表示"到达仓库"
        wx.request({
          url: `${BASE_URL}/api/mini/logistics/traces`,
          method: 'POST',
          header: this._buildHeader('application/json'),
          data: {
            biz_type: 'waybill',
            waybill_no: this.data.waybill_no,
            trace_type: 'arrive',
            location_text: locationText,
            remark: '回仓交接'
          },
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
  onSubmitReturnPhoto() {
    if (this.data.isSubmitting) return;
    if (!this.data.returnPhotoPath) return;

    this.setData({ isSubmitting: true });
    wx.showLoading({ title: '同步交接凭证...', mask: true });

    // A. 创建证据对象
    wx.request({
      url: `${BASE_URL}/api/mini/logistics/evidences`,
      method: 'POST',
      header: this._buildHeader('application/json'),
      data: {
        trace_id: this.data.returnTraceId,
        evidence_type: 'image'
      },
      success: (res2) => {
        const body2 = res2.data;
        if (!body2 || !body2.ok) {
          wx.showToast({ title: '创建凭证失败', icon: 'none' });
          this.setData({ isSubmitting: false });
          return;
        }
        const evidenceId = body2.data.evidence_id;

        // B. 上传图片文件
        wx.uploadFile({
          url: `${BASE_URL}/api/mini/logistics/evidences/${evidenceId}/images`,
          filePath: this.data.returnPhotoPath,
          name: 'file',
          header: this._buildHeader(),
          success: (res3) => {
            let body3;
            try { body3 = JSON.parse(res3.data); } catch(e) { body3 = null; }

            if (!body3 || !body3.ok) {
              wx.showToast({ title: '图片同步失败', icon: 'none' });
              this.setData({ isSubmitting: false });
              return;
            }

            const now = this._formatTime(new Date());
            wx.showToast({ title: '交接完成', icon: 'success' });
            this.setData({
              returnStage: 'completed',
              returnPhotoPreview: body3.data.preview_url,
              returnPhotoTime: now,
              isSubmitting: false
            });
            this._syncReturnCache();
          },
          fail: () => {
            wx.showToast({ title: '网络异常', icon: 'none' });
            this.setData({ isSubmitting: false });
          }
        });
      },
      fail: () => {
        wx.showToast({ title: '请求失败', icon: 'none' });
        this.setData({ isSubmitting: false });
      }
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