// pages/index/index.js
Page({
  data: {
    searchWaybillNo: "", 
    waybill_no: "", 
    nodes: [], 
    activeNodeId: null, 
    displayNode: {},    
    tempImagePath: ""   
  },

  onInputWaybill(e) { this.setData({ searchWaybillNo: e.detail.value }); },

  scanCode() {
    wx.scanCode({
      success: (res) => { this.setData({ searchWaybillNo: res.result }); this.onSearch(); }
    });
  },

  onSearch() {
    if (!this.data.searchWaybillNo) return wx.showToast({ title: '请输入运单号', icon: 'none' });
    wx.showLoading({ title: '正在查询路线' });
    setTimeout(() => { wx.hideLoading(); this.mockFetchRouteData(this.data.searchWaybillNo); }, 600);
  },

  mockFetchRouteData(waybillNo) {
    // 新增 action_state: WAIT_DEPART(待出发) -> IN_TRANSIT(前往中) -> WAIT_UPLOAD(待传图)
    const mockNodes = [
      { node_id: 1, store_name: "广州天河城店 (起点)", status: "COMPLETED", action_state: "COMPLETED", image_access_key: "img_GZ_TH_001", contact_name: "陈店长", contact_phone: "13800201111", address: "广州市天河区天河路208号", goods_info: "冰鲜海产 x 2箱", lat: 23.137588, lng: 113.328755 },
      { node_id: 2, store_name: "珠江新城花城汇店", status: "CURRENT", action_state: "WAIT_DEPART", image_access_key: null, contact_name: "林经理", contact_phone: "13900202222", address: "广州市天河区花城汇南区B1层", goods_info: "电子产品 x 5件", lat: 23.119777, lng: 113.326225 },
      { node_id: 3, store_name: "广州塔纪念品店 (终点)", status: "PENDING", action_state: "WAIT_DEPART", image_access_key: null, contact_name: "张主管", contact_phone: "13700203333", address: "广州市海珠区阅江西路222号首层", goods_info: "文创周边 x 10包", lat: 23.106479, lng: 113.324499 }
    ];

    const currentNode = mockNodes.find(n => n.status === 'CURRENT') || mockNodes[mockNodes.length - 1];

    this.setData({
      waybill_no: waybillNo,
      nodes: mockNodes,
      activeNodeId: currentNode.node_id,
      displayNode: currentNode,
      tempImagePath: "" 
    });
  },

  onSelectNode(e) {
    const id = e.currentTarget.dataset.id;
    const selectedNode = this.data.nodes.find(n => n.node_id === id);
    this.setData({ activeNodeId: id, displayNode: selectedNode, tempImagePath: "" });
  },

  openMap() {
    const node = this.data.displayNode;
    wx.openLocation({ latitude: node.lat, longitude: node.lng, name: node.store_name, address: node.address, scale: 15 });
  },

  // 动作 1：点击已出发
  markDepart() {
    wx.showLoading({ title: '状态更新中' });
    setTimeout(() => {
      wx.hideLoading();
      this.updateCurrentActionState('IN_TRANSIT');
      wx.showToast({ title: '已记录出发时间', icon: 'success' });
    }, 500);
  },

  // 动作 2：点击已到达 -> 对应接口：创建到店留痕 (trace_type: 'arrive')
  markArrive() {
    wx.showLoading({ title: '上报到达中' });
    // 真实环境预留：
    // wx.request({
    //   url: 'https://你的域名/api/mini/logistics/traces',
    //   method: 'POST',
    //   data: {
    //     waybill_no: this.data.waybill_no,
    //     trace_type: 'arrive',
    //     trace_source: 'mini'
    //   },
    //   success: (res) => { ... }
    // });
    setTimeout(() => {
      wx.hideLoading();
      this.updateCurrentActionState('WAIT_UPLOAD');
      wx.showToast({ title: '已记录到达时间', icon: 'success' });
    }, 500);
  },

  // 辅助函数：更新当前节点的子状态
  updateCurrentActionState(newState) {
    const currentNodes = [...this.data.nodes];
    const currentIndex = currentNodes.findIndex(n => n.node_id === this.data.activeNodeId);
    if (currentIndex !== -1) {
      currentNodes[currentIndex].action_state = newState;
      this.setData({ nodes: currentNodes, displayNode: currentNodes[currentIndex] });
    }
  },

  onUploadImage() {
    wx.chooseMedia({
      count: 1, mediaType: ['image'], sourceType: ['album', 'camera'],
      success: (res) => { this.setData({ tempImagePath: res.tempFiles[0].tempFilePath }); }
    });
  },

  // 动作 3：上传留痕并打卡完成 -> 对应规范：调用图片服务 + 创建证据 (evidence_type: 'image') + 挂接证据
  submitPhoto() {
    if (!this.data.tempImagePath) return wx.showToast({ title: '请先拍摄照片', icon: 'error' });
    wx.showLoading({ title: '上传并核销中...' });

    // 真实流转模拟（参考统一命名状态机与接口清单）：
    // 1. 上传图片 (POST /api/images/upload) -> 拿到 image_access_key
    // 2. 建立签收留痕事件 (POST /api/mini/logistics/traces) -> trace_type: 'sign', trace_source: 'mini' -> 拿到 trace_id
    // 3. 创建与挂载证据对象 (POST /api/mini/logistics/evidences) -> evidence_type: 'image', trace_id: trace_id, image_access_key: key

    setTimeout(() => {
      wx.hideLoading();
      wx.showToast({ title: '打卡并留痕成功', icon: 'success' });
      this.mockUnlockNextNode();
    }, 1200);
  },

  mockUnlockNextNode() {
    const currentNodes = [...this.data.nodes];
    const currentIndex = currentNodes.findIndex(n => n.node_id === this.data.activeNodeId);
    
    if (currentIndex !== -1) {
      currentNodes[currentIndex].status = 'COMPLETED';
      currentNodes[currentIndex].action_state = 'COMPLETED';
      currentNodes[currentIndex].image_access_key = 'img_GZ_mock_' + Math.floor(Math.random()*10000);
      
      if (currentIndex + 1 < currentNodes.length) {
        currentNodes[currentIndex + 1].status = 'CURRENT';
        currentNodes[currentIndex + 1].action_state = 'WAIT_DEPART'; // 下一站重置为待出发
        this.setData({
          nodes: currentNodes,
          activeNodeId: currentNodes[currentIndex + 1].node_id,
          displayNode: currentNodes[currentIndex + 1],
          tempImagePath: ""
        });
        return;
      }
    }
    this.setData({ nodes: currentNodes, tempImagePath: "" });
    wx.showModal({ title: '配送完成', content: '所有站点均已送达！', showCancel: false });
  }
});