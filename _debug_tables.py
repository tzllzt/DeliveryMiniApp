import urllib.request, json, http.cookiejar

cj = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))

login_data = json.dumps({
    "jsonrpc": "2.0", "method": "call",
    "params": {"db": "odoo_logistics_prod", "login": "feat_admin_0413@example.com", "password": "Temp123456"}
}).encode("utf-8")

login_req = urllib.request.Request("http://8.166.131.218/web/session/authenticate",
    data=login_data, headers={"Content-Type": "application/json"})
resp = opener.open(login_req)
uid = json.loads(resp.read().decode()).get("result", {}).get("uid")
print("Login uid:", uid)

def call_kw(model, method, args, kwargs=None):
    data = json.dumps({
        "jsonrpc": "2.0", "method": "call",
        "params": {"model": model, "method": method, "args": args, "kwargs": kwargs or {}}
    }).encode("utf-8")
    req = urllib.request.Request(
        f"http://8.166.131.218/web/dataset/call_kw/{model}/{method}",
        data=data, headers={"Content-Type": "application/json"}
    )
    resp = opener.open(req)
    result = json.loads(resp.read().decode())
    if result.get("error"):
        print("RPC ERROR:", json.dumps(result["error"], indent=2, ensure_ascii=False)[:300])
        return None
    return result.get("result")

# 1. Check dispatch table
print("\n=== logistics.dispatch.waybill.stop ===")
dispatch_stops = call_kw("logistics.dispatch.waybill.stop", "search_read",
    [[["waybill_id.name", "=", "LC20260423000019"]]],
    {"fields": ["stop_seq", "store_name", "lat", "lng"], "limit": 3, "order": "stop_seq"})
if dispatch_stops:
    for s in dispatch_stops[:3]:
        print(f"  #{s.get('stop_seq')}  {s.get('store_name','')[:20]}  lat={s.get('lat')}  lng={s.get('lng')}")
else:
    print("  (empty or model not found)")

# 2. Check trace table  
print("\n=== logistics.waybill.stop ===")
trace_stops = call_kw("logistics.waybill.stop", "search_read",
    [[["waybill_no", "=", "LC20260423000019"]]],
    {"fields": ["stop_seq", "store_name", "lat", "lng"], "limit": 3, "order": "stop_seq"})
if trace_stops:
    for s in trace_stops[:3]:
        print(f"  #{s.get('stop_seq')}  {s.get('store_name','')[:20]}  lat={s.get('lat')}  lng={s.get('lng')}")
else:
    print("  (empty or model not found)")
