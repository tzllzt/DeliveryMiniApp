/**
 * 天枢物流 - 管理员端 Excel 处理引擎
 * 实现：拿货单识别、批次日期提取、YD 单号续尾算法
 */
export const processExcelData = (rows, lastWaybillIndex = 0) => {
  if (!rows || rows.length === 0) return null;

  // 1. 识别表头：判断是“拿货表”还是“系统表”
  // 拿货表样例表头可能在第一行，也可能由合并单元格
  // 我们通过关键字匹配
  const flatRows = rows.map(r => r.join('|')).join('\n');
  const isTakingSheet = flatRows.includes('\u6536\u8d27\u5355\u4f4d') && flatRows.includes('\u6536\u8d27\u5730\u5740');
  
  console.log('[Excel 识别] 是否为拿货单原表:', isTakingSheet);

  // 提取批次号 (LC或PC开头)
  let batchNo = "";
  const batchMatch = flatRows.match(/[LP]C\d{8,16}/); // 匹配 LC/PC + 8-16位数字，兼容较短的批次号
  batchNo = batchMatch ? batchMatch[0] : "";

  // 2. 提取日期：从 LC20260423000020 中提取 20260423
  const dateMatch = batchNo.match(/[LP]C(\d{8})/);
  const dateStr = dateMatch ? dateMatch[1] : new Date().toISOString().slice(0,10).replace(/-/g, '');

  const processedRows = [];
  let currentIdx = lastWaybillIndex;

  let startIdx = 0;
  let colMap = { waybill: -1, store: -1, address: -1, goods: -1, lat: -1, lng: -1, contactName: -1, contactPhone: -1 };

  if (isTakingSheet) {
    startIdx = rows.findIndex(r => r.includes('\u6536\u8d27\u5355\u4f4d')) + 1;
    if (startIdx <= 0) startIdx = 1;
  } else {
    // 系统表：通常首行是表头
    startIdx = 1;
    if (rows[0] && rows[0].length > 0) {
      let hr = rows[0].map(s => String(s || '').trim());
      let w = hr.findIndex(h => h.includes('运单号')); if(w >= 0) colMap.waybill = w;
      let s = hr.findIndex(h => h.includes('门店名称') || h.includes('收货单位')); if(s >= 0) colMap.store = s;
      let a = hr.findIndex(h => h.includes('详细地址') || h.includes('收货地址')); if(a >= 0) colMap.address = a;
      let g = hr.findIndex(h => h.includes('货物信息')); if(g >= 0) colMap.goods = g;
      let lat = hr.findIndex(h => h === '纬度' || h.includes('维度') || h.includes('lat')); if(lat >= 0) colMap.lat = lat;
      let lng = hr.findIndex(h => h === '经度' || h.includes('lng')); if(lng >= 0) colMap.lng = lng;
      let contactName = hr.findIndex(h => h.includes('联系人')); if(contactName >= 0) colMap.contactName = contactName;
      let contactPhone = hr.findIndex(h => h.includes('联系电话')); if(contactPhone >= 0) colMap.contactPhone = contactPhone;
    }
  }
  
  const dataRows = rows.slice(startIdx);
  
  dataRows.forEach(row => {
    if (!row || row.length < 2 || !row[0]) return;
    if (String(row[0]).includes('\u5408\u8ba1')) return;

    currentIdx++;
    const newWaybillNo = `YD${dateStr}${String(currentIdx).padStart(5, '0')}`;
    
    if (isTakingSheet) {
      const storeName = row[0];
      const address = row[1];
      const zheng = row[2] || 0;
      const san = row[3] || 0;
      const weight = row[4] || 0;
      const cube = row[5] || 0;

      processedRows.push({
        batch_no: batchNo,
        waybill_no: newWaybillNo,
        store_name: storeName,
        address: address,
        lat: 0,
        lng: 0,
        contact_name: "",
        contact_phone: "",
        goods_info: `整:${zheng} / 散:${san} / 重:${weight}kg / 方:${cube}m\u00b3`
      });
    } else {
      let rawWaybill = (row[colMap.waybill] || '').toString().trim();
      // 如果单号为空，或者是像 1, 2, 3 这样的简单数字，或者是虽然填了但格式不对，
      // 我们就认为它需要自动生成 YD 分支单号
      let useAutoNo = !rawWaybill || /^\d+$/.test(rawWaybill) || !rawWaybill.startsWith('YD');
      
      processedRows.push({
        batch_no: batchNo,
        waybill_no: useAutoNo ? newWaybillNo : rawWaybill,
        store_name: row[colMap.store],
        address: row[colMap.address],
        lat: colMap.lat >= 0 ? row[colMap.lat] : 0,
        lng: colMap.lng >= 0 ? row[colMap.lng] : 0,
        contact_name: colMap.contactName >= 0 ? row[colMap.contactName] : "",
        contact_phone: colMap.contactPhone >= 0 ? row[colMap.contactPhone] : "",
        goods_info: row[colMap.goods] || '普通货物'
      });
    }
  });

  return { 
    batchNo, 
    dateStr, 
    count: processedRows.length,
    lastIndex: currentIdx,
    items: processedRows 
  };
};
