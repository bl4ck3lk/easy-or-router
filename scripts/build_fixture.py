"""Cuts a small model-router fixture from the public OpenRouter API answer."""
import json, sys, time, urllib.request, datetime

raw = json.load(open(sys.argv[1]))["data"]
out_path = sys.argv[2]
# Further arguments name models to include whatever their rank, if they pass ok().
extra = sys.argv[3:]
TASKS = {"code_read": ["coding_index", "engineering_index", "intelligence_index"],
         "code_review": ["coding_index", "engineering_index", "intelligence_index"],
         "code_edit": ["coding_index", "agentic_index", "engineering_index", "intelligence_index"],
         "summarise": ["intelligence_index"], "extract": ["intelligence_index"],
         "long_context": ["intelligence_index"], "reason": ["intelligence_index"]}

def ok(m):
    sp = m.get("supported_parameters") or []
    aa = (m.get("benchmarks") or {}).get("artificial_analysis") or {}
    p = m.get("pricing") or {}
    try:
        pin, pout = float(p.get("prompt", -1)), float(p.get("completion", -1))
    except ValueError:
        return False
    return ("tools" in sp and not m["id"].startswith("~") and ":" not in m["id"]
            and "text" in m["architecture"].get("output_modalities", [])
            and aa.get("intelligence_index") is not None and pin > 0 and pout > 0
            and not m.get("expiration_date"))

cands = [m for m in raw if ok(m)]
missing = [x for x in extra if x not in {m["id"] for m in cands}]
if missing: sys.exit(f"not usable (no tools, no benchmark score, or unknown): {missing}")
aa = lambda m: m["benchmarks"]["artificial_analysis"]
by_int = sorted(cands, key=lambda m: -aa(m)["intelligence_index"])
by_price = sorted(cands, key=lambda m: float(m["pricing"]["completion"]))
picked, seen = [], set()
for m in by_int[:7] + by_price[:7] + [m for m in cands if m["id"] in extra]:
    if m["id"] not in seen:
        seen.add(m["id"]); picked.append(m)

def endpoints(mid):
    with urllib.request.urlopen(f"https://openrouter.ai/api/v1/models/{mid}/endpoints", timeout=20) as r:
        return json.load(r)["data"]["endpoints"]

def num(v):
    if isinstance(v, (int, float)): return v
    if isinstance(v, dict):
        for k in ("p50", "median", "avg"):
            if isinstance(v.get(k), (int, float)): return v[k]
    return None

def k(n): return f"{n/1_000_000:g}m" if n >= 1_000_000 else f"{round(n/1000)}k"
def usd(n): return f"${n:g}"

models, shapes = [], []
for m in picked:
    eps = endpoints(m["id"]); time.sleep(0.2)
    shapes += [(e.get("tag"), e.get("throughput_last_30m"), e.get("latency_last_30m")) for e in eps]
    a = aa(m)
    price = {"in": round(float(m["pricing"]["prompt"]) * 1e6, 6), "out": round(float(m["pricing"]["completion"]) * 1e6, 6)}
    cr = m["pricing"].get("input_cache_read")
    if cr is not None: price["cache_read"] = round(float(cr) * 1e6, 6)
    tps = [num(e.get("throughput_last_30m")) for e in eps]; tps = [t for t in tps if t]
    lat = [num(e.get("latency_last_30m")) for e in eps]; lat = [t for t in lat if t]
    up = [e.get("uptime_last_30m") for e in eps if e.get("uptime_last_30m") is not None]
    scores = {"intelligence": a.get("intelligence_index"), "coding": a.get("coding_index"),
              "agentic": a.get("agentic_index"), "engineering": a.get("engineering_index"),
              "decision": a.get("decision_index")}
    fit = {}
    for task, keys in TASKS.items():
        v = next((a[x] for x in keys if a.get(x) is not None), None)
        if v is not None and not (task == "long_context" and m["context_length"] < 200_000):
            fit[task] = round(v / 100, 2)
    first = m["description"].replace("\n", " ").split(". ")[0]
    strengths = " ".join(first.split()[:12]).rstrip(".,;")
    sc = " ".join(f"{n} {v}" for n, v in (("int", scores["intelligence"]), ("cod", scores["coding"]), ("eng", scores["engineering"])) if v is not None)
    rec = {"id": m["id"], "author": m["id"].split("/")[0],
           "released": datetime.datetime.fromtimestamp(m["created"], datetime.timezone.utc).date().isoformat(),
           "expires": None, "ctx": m["context_length"], "max_out": m["top_provider"].get("max_completion_tokens"),
           "in": m["architecture"]["input_modalities"], "price": price,
           "structured": "structured_outputs" in m["supported_parameters"],
           "zdr": None, "providers": sorted({e["provider_name"] for e in eps}),
           "tps": round(max(tps)) if tps else None, "latency_ms": round(min(lat)) if lat else None,
           "uptime": round(max(up), 1) if up else None, "scores": scores, "fit": fit, "strengths": strengths}
    rec["line"] = f'{rec["id"]} | {usd(price["in"])}/{usd(price["out"])} | {k(rec["ctx"])} | {sc} | {strengths}'
    models.append(rec)

models.sort(key=lambda r: (-r["scores"]["intelligence"], r["price"]["out"]))
shortlists = {t: [r["id"] for r in sorted((r for r in models if t in r["fit"]), key=lambda r: (-r["fit"][t], r["price"]["out"]))] for t in TASKS}
now = datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
doc = {"schema_version": 1, "generated_at": now, "sources": {"openrouter_models": now, "openrouter_endpoints": now},
       "task_types": list(TASKS), "shortlists": shortlists, "models": models}
json.dump(doc, open(out_path, "w"), indent=1)
print(len(models), "models;", len(open(out_path).read()), "bytes")
print("tags:", sorted({str(s[0]) for s in shapes})[:20])
print("throughput sample:", next((s[1] for s in shapes if s[1] is not None), None))
print("latency sample:", next((s[2] for s in shapes if s[2] is not None), None))
for r in models: print(r["line"])
