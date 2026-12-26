#!/usr/bin/env python3
"""Fresh For Less online store tools: manage the website's products in Square.

Run from the repo root, for example:
    python3 scripts/shop/shop.py list
    python3 scripts/shop/shop.py add "Red Chile Powder" --size "8 oz bag" --price 9 --stock 20 --heat Medium
    python3 scripts/shop/shop.py add ... --save          # writes only with --save

Every command that changes Square is a dry run unless --save is given: it prints exactly what
would change first. The tools only ever touch items in the "Website Shop" category and stock at
the "Fresh For Less Online" location. They never read or change the wholesale ERP's payment links
or orders (see CLAUDE.md, "Retail vs. Wholesale").

Environment:
    SQUARE_ENV            production (default) or sandbox
    SQUARE_ACCESS_TOKEN   defaults to "proxy-injected": in Claude's cloud environment the network
                          proxy adds the real token, so it never appears in code or logs.
"""
import argparse
import csv
import datetime
import json
import mimetypes
import os
import re
import sys
import urllib.error
import urllib.request
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(HERE, "config.json")
SHIPPING_PATH = os.path.join(HERE, "shipping.json")
ENV = os.environ.get("SQUARE_ENV", "production")
BASE = {"production": "https://connect.squareup.com", "sandbox": "https://connect.squareupsandbox.com"}[ENV]
TOKEN = os.environ.get("SQUARE_ACCESS_TOKEN", "proxy-injected")
SQUARE_VERSION = "2025-01-23"

LOCATION_NAME = "Fresh For Less Online"
CATEGORY_NAME = "Website Shop"
STORE = {
    "business_name": "Fresh For Less",
    "phone_number": "+1 505-717-5380",
    "website_url": "https://freshforlessnm.com",
    "timezone": "America/Denver",
    "address": {
        "address_line_1": "102-B Sheriff's Posse Rd",
        "locality": "Bernalillo",
        "administrative_district_level_1": "NM",
        "postal_code": "87004",
        "country": "US",
    },
}
HOURS = [(d, "08:00:00", "17:30:00") for d in ("MON", "TUE", "WED", "THU", "FRI", "SAT")] + [("SUN", "08:00:00", "17:00:00")]

# Website fields kept on each Square item (editable in the Square Dashboard too).
FIELDS = {
    "shop_slug": {"type": "STRING", "name": "Website link name", "description": "The product's web address on freshforlessnm.com/shop/, e.g. red-chile-powder."},
    "shop_live": {"type": "BOOLEAN", "name": "Show on website", "description": "Off hides the product from the website without deleting it."},
    "shop_fulfillment": {"type": "SELECTION", "name": "Website delivery", "description": "Whether the product can ship or is pickup only.", "options": ["Ship or pickup", "Pickup only"]},
    "shop_heat": {"type": "SELECTION", "name": "Heat level", "description": "Chile heat shown on the website.", "options": ["Mild", "Medium", "Hot", "Extra hot"]},
    "shop_featured": {"type": "BOOLEAN", "name": "Featured on website", "description": "Shown first on the Shop page."},
    "shop_sort": {"type": "NUMBER", "name": "Website order", "description": "Lower numbers show first on the Shop page."},
}


class SquareError(Exception):
    pass


def api(method, path, body=None, raw=None, content_type="application/json"):
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
    req = urllib.request.Request(BASE + path, data=data, method=method, headers={
        "Authorization": "Bearer " + TOKEN, "Square-Version": SQUARE_VERSION, "Content-Type": content_type, "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            errs = json.loads(e.read()).get("errors", [])
            msg = "; ".join(f"{x.get('code')}: {x.get('detail', '')}" for x in errs)
        except Exception:
            msg = str(e)
        raise SquareError(f"Square said {e.code} on {method} {path}: {msg}") from None


def key():
    return str(uuid.uuid4())


def load_config():
    if os.path.exists(CONFIG_PATH):
        return json.load(open(CONFIG_PATH)).get(ENV, {})
    return {}


def save_config(cfg):
    allcfg = json.load(open(CONFIG_PATH)) if os.path.exists(CONFIG_PATH) else {}
    allcfg[ENV] = cfg
    with open(CONFIG_PATH, "w") as f:
        json.dump(allcfg, f, indent=2, sort_keys=True)
        f.write("\n")


def need_config():
    cfg = load_config()
    if not cfg.get("location_id") or not cfg.get("category_id") or not cfg.get("fields"):
        sys.exit(f"Not set up for {ENV} yet. Run: python3 scripts/shop/shop.py setup --save")
    return cfg


def money(text):
    m = re.fullmatch(r"\$?\s*(\d+)(?:\.(\d{1,2}))?", str(text).strip())
    if not m:
        raise SystemExit(f"Not a price: {text!r} (use 9, 9.50 or $9.50)")
    return int(m.group(1)) * 100 + int((m.group(2) or "0").ljust(2, "0"))


def dollars(cents):
    return "-" if cents is None else f"${cents / 100:,.2f}"


def slugify(name):
    return re.sub(r"-+", "-", re.sub(r"[^a-z0-9]+", "-", name.lower().replace("ñ", "n"))).strip("-")


# ---------- setup ----------

def find_all(types):
    out, cursor = [], None
    while True:
        d = api("GET", f"/v2/catalog/list?types={types}" + (f"&cursor={cursor}" if cursor else ""))
        out += d.get("objects", [])
        cursor = d.get("cursor")
        if not cursor:
            return out


def cmd_setup(args):
    cfg = load_config()
    plan = []
    locs = api("GET", "/v2/locations").get("locations", [])
    loc = next((l for l in locs if l["name"] == LOCATION_NAME), None)
    if loc:
        print(f"OK   location '{LOCATION_NAME}' exists ({loc['id']}, {loc['status']})")
    else:
        plan.append(f"create Square location '{LOCATION_NAME}' (business name Fresh For Less, pickup at {STORE['address']['address_line_1']}, Bernalillo)")
    cats = [o for o in find_all("CATEGORY") if o["category_data"].get("name") == CATEGORY_NAME]
    if cats:
        print(f"OK   category '{CATEGORY_NAME}' exists ({cats[0]['id']})")
    else:
        plan.append(f"create category '{CATEGORY_NAME}'")
    defs = {o["custom_attribute_definition_data"].get("key"): o for o in find_all("CUSTOM_ATTRIBUTE_DEFINITION")}
    missing = [k for k in FIELDS if k not in defs]
    for k in FIELDS:
        if k in defs:
            print(f"OK   website field '{FIELDS[k]['name']}' exists")
    for k in missing:
        plan.append(f"create website field '{FIELDS[k]['name']}' ({k})")
    if not plan:
        cfg = remember(cfg, loc, cats[0], defs)
        print(f"Everything is set up for {ENV}.")
        return
    print("\nWill " + "\n     ".join(plan) if len(plan) == 1 else "\nWill:\n  - " + "\n  - ".join(plan))
    if not args.save:
        print("\nDRY RUN: nothing saved. Add --save to do it.")
        return
    if not loc:
        body = {"location": dict(STORE, name=LOCATION_NAME, type="PHYSICAL", mcc="5411",
                                 description="Online orders from freshforlessnm.com: shipped, or picked up at the store.",
                                 business_hours={"periods": [{"day_of_week": d, "start_local_time": a, "end_local_time": b} for d, a, b in HOURS]})}
        loc = api("POST", "/v2/locations", body)["location"]
        print(f"DONE created location '{LOCATION_NAME}' ({loc['id']})")
    if not cats:
        obj = api("POST", "/v2/catalog/object", {"idempotency_key": key(), "object": {
            "type": "CATEGORY", "id": "#cat", "category_data": {"name": CATEGORY_NAME}}})["catalog_object"]
        cats = [obj]
        print(f"DONE created category '{CATEGORY_NAME}' ({obj['id']})")
    for k in missing:
        f = FIELDS[k]
        data = {"type": f["type"], "name": f["name"], "description": f["description"], "key": k,
                "allowed_object_types": ["ITEM"],
                "seller_visibility": "SELLER_VISIBILITY_READ_WRITE_VALUES",
                "app_visibility": "APP_VISIBILITY_READ_WRITE_VALUES"}
        if f["type"] == "SELECTION":
            data["selection_config"] = {"max_allowed_selections": 1,
                                        "allowed_selections": [{"name": n} for n in f["options"]]}
        if f["type"] == "NUMBER":
            data["number_config"] = {"precision": 0}
        obj = api("POST", "/v2/catalog/object", {"idempotency_key": key(), "object": {
            "type": "CUSTOM_ATTRIBUTE_DEFINITION", "id": "#def", "custom_attribute_definition_data": data}})["catalog_object"]
        defs[k] = obj
        print(f"DONE created website field '{f['name']}'")
    remember(cfg, loc, cats[0], defs)


def remember(cfg, loc, cat, defs):
    fields = {}
    for k, o in defs.items():
        if k not in FIELDS:
            continue
        d = o["custom_attribute_definition_data"]
        entry = {"id": o["id"], "type": d["type"]}
        if d["type"] == "SELECTION":
            entry["options"] = {s["name"]: s["uid"] for s in d.get("selection_config", {}).get("allowed_selections", [])}
        fields[k] = entry
    cfg = {"location_id": loc["id"], "category_id": cat["id"], "fields": fields}
    save_config(cfg)
    print(f"Saved ids to scripts/shop/config.json ({ENV}).")
    return cfg


# ---------- reading ----------

def shop_items(cfg):
    """Only items in the Website Shop category: the tools never touch anything else."""
    out, cursor = [], None
    while True:
        body = {"category_ids": [cfg["category_id"]], "limit": 100}
        if cursor:
            body["cursor"] = cursor
        d = api("POST", "/v2/catalog/search-catalog-items", body)
        out += d.get("items", [])
        cursor = d.get("cursor")
        if not cursor:
            return out


def attr(cfg, item, k):
    want = cfg["fields"].get(k, {}).get("id")
    for v in (item.get("custom_attribute_values") or {}).values():
        if v.get("custom_attribute_definition_id") == want or v.get("key") == k:
            if "selection_uid_values" in v:
                rev = {u: n for n, u in cfg["fields"][k].get("options", {}).items()}
                return ", ".join(rev.get(u, u) for u in v["selection_uid_values"])
            if "number_value" in v:
                return int(float(v["number_value"]))
            for t in ("string_value", "boolean_value"):
                if t in v:
                    return v[t]
    return None


def counts(cfg, var_ids):
    if not var_ids:
        return {}
    d = api("POST", "/v2/inventory/counts/batch-retrieve",
            {"catalog_object_ids": var_ids, "location_ids": [cfg["location_id"]], "states": ["IN_STOCK"]})
    return {c["catalog_object_id"]: c["quantity"] for c in d.get("counts", [])}


def find_item(cfg, ref):
    """Find a Website Shop item by SKU, website link name or (part of) its name."""
    items = shop_items(cfg)
    ref_l = ref.lower()
    hits = []
    for it in items:
        skus = [(v["item_variation_data"].get("sku") or "").lower() for v in it["item_data"].get("variations", [])]
        if ref_l in skus or (attr(cfg, it, "shop_slug") or "").lower() == ref_l:
            return it
        if ref_l in it["item_data"]["name"].lower():
            hits.append(it)
    if len(hits) == 1:
        return hits[0]
    if not hits:
        sys.exit(f"No Website Shop product matches {ref!r}. Run 'list' to see them.")
    sys.exit(f"{ref!r} could be: " + "; ".join(h["item_data"]["name"] for h in hits) + ". Use the SKU or link name.")


def describe(cfg, it, stock=None):
    d = it["item_data"]
    lines = [f"{d['name']}" + ("" if attr(cfg, it, "shop_live") is not False else "   [hidden from website]")]
    for v in d.get("variations", []):
        vd = v["item_variation_data"]
        q = (stock or {}).get(v["id"])
        lines.append(f"   {vd.get('name') or '(one size)'}: {dollars((vd.get('price_money') or {}).get('amount'))}"
                     f"  SKU {vd.get('sku') or '-'}  stock {q if q is not None else 'not counted'}")
    extra = [f"{FIELDS[k]['name']}: {attr(cfg, it, k)}" for k in ("shop_slug", "shop_fulfillment", "shop_heat", "shop_featured", "shop_sort") if attr(cfg, it, k) not in (None, "")]
    if extra:
        lines.append("   " + " | ".join(extra))
    lines.append(f"   photos: {len(d.get('image_ids') or [])}")
    why = location_problem(cfg, it)
    if why:
        lines.append(f"   NEEDS SETUP: {why} (fix: online-only)")
    return "\n".join(lines)


# Website products live only at the online location, so the website's price is never the store's price.
def present_at(obj, loc):
    if obj.get("present_at_all_locations"):
        return loc not in (obj.get("absent_at_location_ids") or [])
    return loc in (obj.get("present_at_location_ids") or [])


def other_locations(cfg, it):
    objs = [it] + it["item_data"].get("variations", [])
    return any(o.get("present_at_all_locations") or any(l != cfg["location_id"] for l in (o.get("present_at_location_ids") or [])) for o in objs)


def location_problem(cfg, it):
    objs = [it] + it["item_data"].get("variations", [])
    if not all(present_at(o, cfg["location_id"]) for o in objs):
        return "not set up at the online location, so the website can't sell it"
    if other_locations(cfg, it):
        return "also set up at another location, so its price is shared with the store"
    return None


def cmd_online_only(args):
    """Make a Website Shop product belong to the online location only: its price becomes the website's
    price alone, and it leaves the store's Square location (and that location's overrides)."""
    cfg = need_config()
    it = find_item(cfg, args.product)
    why = location_problem(cfg, it)
    if not why:
        print(f"OK   {it['item_data']['name']} is already at the online location only.")
        return
    print(f"{it['item_data']['name']}: {why}.")
    print(f"Will make it (and its {len(it['item_data'].get('variations', []))} size(s)) online-only at {cfg['location_id']}; "
          "it stops being sold at the store's Square location. Any Square Dashboard checkout link for it at that location stops working.")
    if not args.save:
        print("\nDRY RUN: nothing saved. Add --save to do it.")
        return
    loc = cfg["location_id"]
    for o in [it] + it["item_data"].get("variations", []):
        o["present_at_all_locations"] = False
        o["present_at_location_ids"] = [loc]
        o.pop("absent_at_location_ids", None)
    for v in it["item_data"].get("variations", []):
        vd = v["item_variation_data"]
        if vd.get("location_overrides"):
            vd["location_overrides"] = [x for x in vd["location_overrides"] if x.get("location_id") == loc]
    api("POST", "/v2/catalog/object", {"idempotency_key": key(), "object": it})
    print("DONE now online-only")


def cmd_list(args):
    cfg = need_config()
    items = shop_items(cfg)
    if not items:
        print("The Website Shop has no products yet.")
        return
    stock = counts(cfg, [v["id"] for it in items for v in it["item_data"].get("variations", [])])
    print(f"{len(items)} product(s) in the Website Shop ({ENV}):\n")
    for it in sorted(items, key=lambda i: (attr(cfg, i, "shop_sort") is None, float(attr(cfg, i, "shop_sort") or 0), i["item_data"]["name"])):
        print(describe(cfg, it, stock) + "\n")


def cmd_show(args):
    cfg = need_config()
    it = find_item(cfg, args.product)
    stock = counts(cfg, [v["id"] for v in it["item_data"].get("variations", [])])
    print(describe(cfg, it, stock))
    if it["item_data"].get("description_plaintext"):
        print("   description: " + it["item_data"]["description_plaintext"])


# ---------- writing ----------

def attr_values(cfg, a):
    vals = {}
    def put(k, value):
        f = cfg["fields"][k]
        if f["type"] == "SELECTION":
            opts = f["options"]
            match = next((n for n in opts if n.lower() == str(value).lower()), None)
            if not match:
                sys.exit(f"{FIELDS[k]['name']} must be one of: {', '.join(opts)}")
            vals[k] = {"selection_uid_values": [opts[match]]}
        elif f["type"] == "BOOLEAN":
            vals[k] = {"boolean_value": bool(value)}
        elif f["type"] == "NUMBER":
            vals[k] = {"number_value": str(int(value))}
        else:
            vals[k] = {"string_value": str(value)}
    if a.get("slug"):
        put("shop_slug", a["slug"])
    if a.get("live") is not None:
        put("shop_live", a["live"])
    if a.get("fulfillment"):
        put("shop_fulfillment", {"ship": "Ship or pickup", "pickup": "Pickup only"}.get(a["fulfillment"], a["fulfillment"]))
    if a.get("heat"):
        put("shop_heat", a["heat"])
    if a.get("featured") is not None:
        put("shop_featured", a["featured"])
    if a.get("sort") is not None:
        put("shop_sort", a["sort"])
    return vals


def set_stock(cfg, var_id, qty):
    api("POST", "/v2/inventory/changes/batch-create", {"idempotency_key": key(), "changes": [{
        "type": "PHYSICAL_COUNT", "physical_count": {
            "catalog_object_id": var_id, "state": "IN_STOCK", "location_id": cfg["location_id"],
            "quantity": str(qty), "occurred_at": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")}}]})


def upload_photo(item_id, path, primary, caption):
    ctype = mimetypes.guess_type(path)[0] or "image/jpeg"
    boundary = "----ffl" + uuid.uuid4().hex
    req = {"idempotency_key": key(), "object_id": item_id, "is_primary": primary,
           "image": {"type": "IMAGE", "id": "#img", "image_data": {"name": os.path.basename(path), "caption": caption}}}
    body = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"request\"\r\nContent-Type: application/json\r\n\r\n"
            + json.dumps(req) + f"\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"image_file\"; filename=\"{os.path.basename(path)}\"\r\n"
            f"Content-Type: {ctype}\r\n\r\n").encode() + open(path, "rb").read() + f"\r\n--{boundary}--\r\n".encode()
    return api("POST", "/v2/catalog/images", raw=body, content_type=f"multipart/form-data; boundary={boundary}")["image"]


def cmd_add(args):
    cfg = need_config()
    price = money(args.price)
    slug = args.slug or slugify(args.name + (" " + args.size if args.size else ""))
    for it in shop_items(cfg):
        if it["item_data"]["name"].lower() == args.name.lower() or attr(cfg, it, "shop_slug") == slug:
            sys.exit(f"Already in the Website Shop: {it['item_data']['name']}. Use set-price / stock instead.")
    for p in args.photo or []:
        if not os.path.exists(p):
            sys.exit(f"Photo not found: {p}")
    vals = attr_values(cfg, {"slug": slug, "live": not args.hidden, "fulfillment": args.fulfillment,
                             "heat": args.heat, "featured": args.featured or None, "sort": args.sort})
    print(f"Will add to the Website Shop ({ENV}):")
    print(f"   {args.name}  ({args.size or 'one size'})  {dollars(price)}  SKU {args.sku or '-'}")
    print(f"   web address: freshforlessnm.com/shop/{slug}/  | {'Pickup only' if args.fulfillment == 'pickup' else 'Ship or pickup'}"
          + (f" | heat {args.heat}" if args.heat else "") + (" | hidden" if args.hidden else ""))
    print(f"   stock at {LOCATION_NAME}: {args.stock if args.stock is not None else 'not counted yet'}  | photos: {len(args.photo or [])}")
    if args.description:
        print(f"   description: {args.description}")
    if not args.save:
        print("\nDRY RUN: nothing saved. Add --save to do it.")
        return
    loc = cfg["location_id"]
    var = {"type": "ITEM_VARIATION", "id": "#var", "present_at_all_locations": False, "present_at_location_ids": [loc],
           "item_variation_data": {"item_id": "#item", "name": args.size or "Regular", "pricing_type": "FIXED_PRICING",
                                   "price_money": {"amount": price, "currency": "USD"}, "track_inventory": True,
                                   "location_overrides": [{"location_id": loc, "track_inventory": True}]}}
    if args.sku:
        var["item_variation_data"]["sku"] = args.sku
    item = {"type": "ITEM", "id": "#item", "present_at_all_locations": False, "present_at_location_ids": [loc],
            "custom_attribute_values": vals,
            "item_data": {"name": args.name, "product_type": "REGULAR", "categories": [{"id": cfg["category_id"]}],
                          "reporting_category": {"id": cfg["category_id"]}, "variations": [var]}}
    if args.description:
        item["item_data"]["description"] = args.description
    res = api("POST", "/v2/catalog/object", {"idempotency_key": key(), "object": item})
    obj = res["catalog_object"]
    var_id = obj["item_data"]["variations"][0]["id"]
    print(f"DONE added {args.name} ({obj['id']})")
    if args.stock is not None:
        set_stock(cfg, var_id, args.stock)
        print(f"DONE stock set to {args.stock}")
    for i, p in enumerate(args.photo or []):
        upload_photo(obj["id"], p, i == 0, args.name)
        print(f"DONE photo {i + 1}: {os.path.basename(p)}")


def cmd_adopt(args):
    """Bring an existing Square item into the Website Shop (used once for the chile pods)."""
    cfg = need_config()
    obj = api("GET", f"/v2/catalog/object/{args.item_id}").get("object")
    if not obj or obj["type"] != "ITEM":
        sys.exit("That id is not a Square item.")
    d = obj["item_data"]
    cats = [c["id"] for c in d.get("categories") or []]
    print(f"Will bring '{d['name']}' into the Website Shop ({ENV}):")
    changes = []
    if cfg["category_id"] not in cats:
        changes.append(f"category: {CATEGORY_NAME}")
    if args.name and args.name != d["name"]:
        changes.append(f"name: {d['name']} -> {args.name}")
    v = d["variations"][0]["item_variation_data"]
    if args.size and args.size != v.get("name"):
        changes.append(f"size: {v.get('name') or '(blank)'} -> {args.size}")
    if args.sku and args.sku != v.get("sku"):
        changes.append(f"SKU: {v.get('sku') or '-'} -> {args.sku}")
    if args.description:
        changes.append(f"description: {args.description}")
    vals = attr_values(cfg, {"slug": args.slug, "live": True, "fulfillment": args.fulfillment, "heat": args.heat, "sort": args.sort})
    changes += [f"{FIELDS[k]['name']}: set" for k in vals]
    changes += [f"photo: {os.path.basename(p)}" for p in args.photo or []]
    print("   " + "\n   ".join(changes))
    print(f"   (stays sold at all locations until the new cart replaces the old Dashboard checkout link)")
    if not args.save:
        print("\nDRY RUN: nothing saved. Add --save to do it.")
        return
    if cfg["category_id"] not in cats:
        d["categories"] = (d.get("categories") or []) + [{"id": cfg["category_id"]}]
    d["reporting_category"] = {"id": cfg["category_id"]}
    if args.name:
        d["name"] = args.name
    if args.description:
        d["description"] = args.description
        d.pop("description_html", None)
        d.pop("description_plaintext", None)
    if args.size:
        v["name"] = args.size
    if args.sku:
        v["sku"] = args.sku
    cav = obj.get("custom_attribute_values") or {}
    cav.update(vals)
    obj["custom_attribute_values"] = cav  # website fields live on the item object, not in item_data
    res = api("POST", "/v2/catalog/object", {"idempotency_key": key(), "object": obj})
    print(f"DONE updated {res['catalog_object']['item_data']['name']}")
    for i, p in enumerate(args.photo or []):
        upload_photo(obj["id"], p, i == 0 and not d.get("image_ids"), d["name"])
        print(f"DONE photo {i + 1}: {os.path.basename(p)}")


def cmd_set_price(args):
    cfg = need_config()
    it = find_item(cfg, args.product)
    var = pick_variation(it, args.size)
    vd = var["item_variation_data"]
    old, new = (vd.get("price_money") or {}).get("amount"), money(args.price)
    if other_locations(cfg, it):
        sys.exit(f"{it['item_data']['name']} is also set up at the store's Square location, so this would change the store's price too. "
                 f"Website prices are kept separate: run 'online-only {args.product}' first.")
    warn = "  (PRICE GOES DOWN: confirm with the owner first)" if old is not None and new < old else ""
    print(f"Will change {it['item_data']['name']} {vd.get('name') or ''}: {dollars(old)} -> {dollars(new)}{warn}")
    if not args.save:
        print("\nDRY RUN: nothing saved. Add --save to do it.")
        return
    vd["price_money"] = {"amount": new, "currency": "USD"}
    vd["pricing_type"] = "FIXED_PRICING"
    api("POST", "/v2/catalog/object", {"idempotency_key": key(), "object": var})
    print("DONE price changed")


def pick_variation(it, size):
    vs = it["item_data"].get("variations", [])
    if len(vs) == 1 and not size:
        return vs[0]
    if size:
        m = [v for v in vs if (v["item_variation_data"].get("name") or "").lower() == size.lower()]
        if m:
            return m[0]
    sys.exit(f"{it['item_data']['name']} comes in: " + ", ".join(v['item_variation_data'].get('name') or '?' for v in vs) + ". Say which with --size.")


def cmd_stock(args):
    cfg = need_config()
    it = find_item(cfg, args.product)
    var = pick_variation(it, args.size)
    cur = counts(cfg, [var["id"]]).get(var["id"])
    cur_n = float(cur) if cur is not None else 0
    new = args.qty if args.mode == "set" else cur_n + args.qty
    if new < 0:
        sys.exit(f"That would make stock {new:g}; there are {cur_n:g}.")
    print(f"Will set {it['item_data']['name']} stock at {LOCATION_NAME}: {cur if cur is not None else 'not counted'} -> {new:g}")
    if not args.save:
        print("\nDRY RUN: nothing saved. Add --save to do it.")
        return
    set_stock(cfg, var["id"], f"{new:g}")
    print("DONE stock updated")


def cmd_visibility(args, live):
    cfg = need_config()
    it = find_item(cfg, args.product)
    print(f"Will {'show' if live else 'hide'} {it['item_data']['name']} {'on' if live else 'from'} the website")
    if not args.save:
        print("\nDRY RUN: nothing saved. Add --save to do it.")
        return
    cav = it.get("custom_attribute_values") or {}
    cav.update(attr_values(cfg, {"live": live}))
    it["custom_attribute_values"] = cav
    api("POST", "/v2/catalog/object", {"idempotency_key": key(), "object": it})
    print("DONE")


def cmd_photo(args):
    cfg = need_config()
    it = find_item(cfg, args.product)
    for p in args.photo:
        if not os.path.exists(p):
            sys.exit(f"Photo not found: {p}")
    print(f"Will add {len(args.photo)} photo(s) to {it['item_data']['name']}" + (" (first one becomes the main photo)" if args.primary else ""))
    if not args.save:
        print("\nDRY RUN: nothing saved. Add --save to do it.")
        return
    for i, p in enumerate(args.photo):
        upload_photo(it["id"], p, args.primary and i == 0, it["item_data"]["name"])
        print(f"DONE photo {i + 1}: {os.path.basename(p)}")


# ---------- orders ----------

ORDER_SOURCE = "Fresh For Less website"
try:
    from zoneinfo import ZoneInfo
    DENVER = ZoneInfo("America/Denver")
except Exception:  # pragma: no cover
    DENVER = datetime.timezone(datetime.timedelta(hours=-7))


def website_orders(cfg, states, days):
    """Paid website orders only: the online location and order source "Fresh For Less website".
    The ERP's invoice orders (another location, source "Morales Produce") are never read."""
    since = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=days)).strftime("%Y-%m-%dT%H:%M:%SZ")
    out, cursor = [], None
    while True:
        body = {"location_ids": [cfg["location_id"]], "limit": 100, "query": {
            "filter": {"state_filter": {"states": states}, "source_filter": {"source_names": [ORDER_SOURCE]},
                       "date_time_filter": {"created_at": {"start_at": since}}},
            "sort": {"sort_field": "CREATED_AT", "sort_order": "DESC"}}}
        if cursor:
            body["cursor"] = cursor
        d = api("POST", "/v2/orders/search", body)
        out += [o for o in d.get("orders", []) if o.get("location_id") == cfg["location_id"]
                and (o.get("source") or {}).get("name") == ORDER_SOURCE]
        cursor = d.get("cursor")
        if not cursor:
            return out


def order_paid(o):
    return bool(o.get("tenders")) and (o.get("net_amount_due_money") or {}).get("amount", 1) == 0


def order_fulfillment(o):
    fs = [f for f in o.get("fulfillments") or [] if f.get("type") in ("SHIPMENT", "PICKUP")]
    return fs[0] if fs else None


def order_recipient(f):
    if not f:
        return {}
    det = f.get("shipment_details") if f["type"] == "SHIPMENT" else f.get("pickup_details")
    return (det or {}).get("recipient") or {}


def order_when(o):
    t = datetime.datetime.fromisoformat(o["created_at"].replace("Z", "+00:00")).astimezone(DENVER)
    return t.strftime("%a %b %-d, %-I:%M %p")


def order_items(o):
    return ", ".join(f"{li.get('quantity')} x {li.get('name')}" + (f" ({li['variation_name']})" if li.get("variation_name") else "")
                     for li in o.get("line_items") or [])


def describe_order(o):
    f = order_fulfillment(o)
    r = order_recipient(f)
    a = r.get("address") or {}
    if f and f["type"] == "SHIPMENT":
        how = f"SHIP to {r.get('display_name') or '?'}, {a.get('locality', '?')}, {a.get('administrative_district_level_1', '')}"
        det = f.get("shipment_details") or {}
        if det.get("tracking_number"):
            how += f"  tracking {det.get('carrier') or ''} {det['tracking_number']}"
    elif f:
        how = f"PICKUP for {r.get('display_name') or '?'}" + (f" {r['phone_number']}" if r.get("phone_number") else "")
    else:
        how = "no delivery info"
    done = f and f.get("state") == "COMPLETED"
    status = "done" if done or o.get("state") == "COMPLETED" else ("to do" if order_paid(o) else "NOT PAID")
    # Orders from the Spanish pages carry metadata lang=es (src/shop/api.js).
    spanish = "\n   Ordered in Spanish (call them in Spanish)" if (o.get("metadata") or {}).get("lang") == "es" else ""
    return (f"{o.get('reference_id') or o['id']}  {order_when(o)}  {dollars(o['total_money']['amount'])}  [{status}]\n"
            f"   {order_items(o)}\n   {how}{spanish}")


def cmd_orders(args):
    cfg = need_config()
    states = ["OPEN", "COMPLETED"] if args.all else ["OPEN"]
    orders = [o for o in website_orders(cfg, states, args.days) if order_paid(o)]
    if not args.all:
        orders = [o for o in orders if (order_fulfillment(o) or {}).get("state") != "COMPLETED"]
    if args.csv:
        ship = [o for o in orders if (order_fulfillment(o) or {}).get("type") == "SHIPMENT"
                and order_fulfillment(o).get("state") != "COMPLETED"]
        with open(args.csv, "w", newline="") as fh:
            w = csv.writer(fh)
            w.writerow(["Order ID", "Name", "Company", "Address", "Address 2", "City", "State", "Zip", "Country",
                        "Email", "Phone", "Items", "Order Total"])
            for o in ship:
                r = order_recipient(order_fulfillment(o))
                a = r.get("address") or {}
                w.writerow([o.get("reference_id") or o["id"], r.get("display_name", ""), a.get("organization", ""),
                            a.get("address_line_1", ""), a.get("address_line_2", ""), a.get("locality", ""),
                            a.get("administrative_district_level_1", ""), a.get("postal_code", ""), a.get("country", "US"),
                            r.get("email_address", ""), r.get("phone_number", ""), order_items(o),
                            f"{o['total_money']['amount'] / 100:.2f}"])
        print(f"Wrote {len(ship)} shipping order(s) to {args.csv} for Pirate Ship (Import spreadsheet).")
        return
    if not orders:
        print(f"No {'' if args.all else 'open '}website orders in the last {args.days} days ({ENV}).")
        return
    n_ship = sum(1 for o in orders if (order_fulfillment(o) or {}).get("type") == "SHIPMENT")
    print(f"{len(orders)} {'' if args.all else 'open '}website order(s) ({ENV}): {n_ship} to ship, {len(orders) - n_ship} pickup\n")
    for o in orders:
        print(describe_order(o) + "\n")


def cmd_fulfill(args):
    """Mark a website order shipped (with tracking) or picked up."""
    cfg = need_config()
    ref = args.order.upper()
    hits = [o for o in website_orders(cfg, ["OPEN", "COMPLETED"], 120) if (o.get("reference_id") or "").upper() == ref or o["id"] == args.order]
    if not hits:
        sys.exit(f"No website order {args.order} in the last 120 days. Run 'orders' to see them.")
    o = hits[0]
    f = order_fulfillment(o)
    if not order_paid(o):
        sys.exit(f"{ref} isn't paid, so it can't be marked done.")
    if not f:
        sys.exit(f"{ref} has no shipping or pickup details.")
    if f.get("state") == "COMPLETED":
        sys.exit(f"{ref} is already marked done.")
    if f["type"] == "SHIPMENT" and not args.tracking:
        sys.exit(f"{ref} ships: give the tracking number with --tracking.")
    print(describe_order(o))
    print(f"Will mark it {'SHIPPED by ' + args.carrier + ' tracking ' + args.tracking if f['type'] == 'SHIPMENT' else 'PICKED UP'}.")
    if not args.save:
        print("\nDRY RUN: nothing saved. Add --save to do it.")
        return
    upd = {"uid": f["uid"], "state": "COMPLETED"}
    if f["type"] == "SHIPMENT":
        upd["shipment_details"] = {"carrier": args.carrier, "tracking_number": args.tracking,
                                   "shipped_at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")}
    api("PUT", f"/v2/orders/{o['id']}", {"idempotency_key": key(), "order": {
        "location_id": o["location_id"], "version": o["version"], "fulfillments": [upd], "state": "COMPLETED"}})
    print("DONE")


# ---------- order alerts (Square webhook) ----------

WEBHOOK_NAME = "Fresh For Less website orders"
WEBHOOK_URL = {"production": "https://freshforlessnm.com/api/shop/square-webhook",
               "sandbox": "https://shop-morales-produce.joseluis-973.workers.dev/api/shop/square-webhook"}[ENV]
WEBHOOK_EVENTS = ["payment.created", "payment.updated", "order.fulfillment.updated"]


def cmd_webhook(args):
    """Square webhook subscription that tells the website when a payment completes (order alerts).
    Only the subscription for the website's own URL is ever created or changed. The signature key is
    never printed: copy it from the Square Developer Dashboard into Cloudflare."""
    subs, cursor = [], None
    while True:
        d = api("GET", "/v2/webhooks/subscriptions?include_disabled=true" + (f"&cursor={cursor}" if cursor else ""))
        subs += d.get("subscriptions", [])
        cursor = d.get("cursor")
        if not cursor:
            break
    mine = [s for s in subs if s.get("notification_url") == WEBHOOK_URL]
    secret = "SQUARE_WEBHOOK_KEY_LIVE" if ENV == "production" else "SQUARE_WEBHOOK_KEY_SANDBOX"
    steps = (f"Then in the Square Developer Dashboard open the app, Webhooks, Subscriptions, '{WEBHOOK_NAME}', "
             f"copy its signature key, and in Cloudflare (Workers & Pages, shop-morales-produce, Settings, "
             f"Variables and Secrets) add it as {secret}, type Secret.")
    if mine:
        s = mine[0]
        print(f"OK   webhook '{s.get('name')}' ({s['id']}) -> {s['notification_url']}  "
              f"events {', '.join(s.get('event_types', []))}  {'enabled' if s.get('enabled') else 'DISABLED'}")
        if set(s.get("event_types", [])) != set(WEBHOOK_EVENTS) or not s.get("enabled"):
            print("Will fix its events and turn it on.")
            if args.save:
                api("PUT", f"/v2/webhooks/subscriptions/{s['id']}", {"subscription": {
                    "event_types": WEBHOOK_EVENTS, "enabled": True}})
                print("DONE")
        return
    print(f"Will create webhook '{WEBHOOK_NAME}' -> {WEBHOOK_URL} for {', '.join(WEBHOOK_EVENTS)} ({ENV}).")
    if not args.save:
        print("\nDRY RUN: nothing saved. Add --save to do it.")
        return
    res = api("POST", "/v2/webhooks/subscriptions", {"idempotency_key": key(), "subscription": {
        "name": WEBHOOK_NAME, "event_types": WEBHOOK_EVENTS, "notification_url": WEBHOOK_URL,
        "api_version": SQUARE_VERSION}})
    print(f"DONE created webhook {res['subscription']['id']} (signature key not shown).")
    print(steps)


# ---------- go-live check ----------

CF_ACCOUNT = "9739cb349cc2a0d36b594a10f373b1a6"
CF_WORKER = "shop-morales-produce"
CF_D1 = "f430ba84-57fe-43de-9166-ddc36b87d831"
SITE = {"production": "https://freshforlessnm.com", "sandbox": "https://shop-morales-produce.joseluis-973.workers.dev"}[ENV]


def cloudflare(method, path, body=None):
    """Cloudflare API (read-only use here). In Claude's cloud environment the proxy adds the token."""
    req = urllib.request.Request("https://api.cloudflare.com/client/v4" + path, method=method,
                                 data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Authorization": "Bearer " + os.environ.get("CLOUDFLARE_API_TOKEN", "proxy-injected"),
                                          "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=30) as r:
        d = json.loads(r.read())
    if not d.get("success"):
        raise RuntimeError(str(d.get("errors")))
    return d["result"]


def cmd_tasks(args):
    """The store's to-do list (src/shop/tasks.js), read from the store database. Changes nothing:
    close, hand over and add tasks by voice (shop_update_task, shop_add_task)."""
    mode = "sandbox" if ENV == "sandbox" else "production"
    sql = ("SELECT id, kind, title, who, assignee, lang, status, created_at, due_at, done_by FROM tasks "
           "WHERE mode = ? AND (status = 'open' OR (? = 1 AND done_at >= datetime('now', '-7 days'))) ORDER BY status = 'done', created_at, id")
    rows = cloudflare("POST", f"/accounts/{CF_ACCOUNT}/d1/database/{CF_D1}/query",
                      {"sql": sql, "params": [mode, 1 if args.all else 0]})[0]["results"]
    if args.person:
        rows = [r for r in rows if r["assignee"].lower().startswith(args.person.lower())]
    if not rows:
        print(f"Nothing {'' if args.all else 'open '}on the store list ({ENV}).")
        return
    now = datetime.datetime.now(datetime.timezone.utc).isoformat()
    open_rows = [r for r in rows if r["status"] == "open"]
    late = sum(1 for r in open_rows if r["due_at"] and r["due_at"] <= now)
    print(f"{len(open_rows)} open on the store list ({ENV}){f', {late} overdue' if late else ''}:\n")
    for r in rows:
        flags = [r["assignee"], r["created_at"][:10]]
        if r["status"] == "done":
            flags.append(f"done by {r['done_by'] or '?'}")
        elif r["due_at"] and r["due_at"] <= now:
            flags.append("OVERDUE")
        if r["lang"] == "es":
            flags.append("Spanish")
        print(f"#{r['id']:<4} {r['title']}{': ' + r['who'] if r['who'] else ''}  ({', '.join(flags)})")


def cmd_ready(args):
    """Everything the shop needs before checkout can go live, as a checklist. Reads only; changes nothing."""
    rows = []  # (ok: True/False/None, text, what to do)

    def check(label, fn):
        try:
            rows.extend(fn())
        except Exception as e:  # one failed lookup shouldn't hide the rest
            rows.append((None, f"{label}: couldn't check ({str(e)[:120]})", ""))

    cfg = need_config()

    def square_side():
        out = []
        loc = api("GET", f"/v2/locations/{cfg['location_id']}").get("location", {})
        out.append((loc.get("status") == "ACTIVE", f"Square location {LOCATION_NAME} is {loc.get('status', 'missing')}", "run setup"))
        items = shop_items(cfg)
        live = [it for it in items if attr(cfg, it, "shop_live") is not False]
        out.append((bool(live), f"{len(live)} product(s) set to show on the website", "add a product, or show-on-site one"))
        stock = counts(cfg, [v["id"] for it in live for v in it["item_data"].get("variations", [])])
        for it in live:
            name = it["item_data"]["name"]
            why = location_problem(cfg, it)
            out.append((not why, f"{name}: " + (why or "set up at the online location only"), f"online-only {attr(cfg, it, 'shop_slug') or repr(name)} --save"))
            out.append((bool(it["item_data"].get("image_ids")), f"{name}: {len(it['item_data'].get('image_ids') or [])} photo(s)", "add a real photo (photo command or Square app)"))
            for v in it["item_data"].get("variations", []):
                vd = v["item_variation_data"]
                label = f"{name}{' (' + vd['name'] + ')' if vd.get('name') and vd['name'] != 'Regular' else ''}"
                price = (vd.get("price_money") or {}).get("amount")
                q = stock.get(v["id"])
                out.append((bool(price) and bool(q), f"{label}: {dollars(price)}, stock {q if q is not None else 'not counted'}", "set a price and stock"))
        ship = json.load(open(SHIPPING_PATH)).get(ENV, {})
        fee = ship.get("flat_fee_cents")
        out.append((fee is not None, "Shipping price " + (f"{dollars(fee)} per order" + (f", free over {dollars(ship['free_over_cents'])}" if ship.get("free_over_cents") else "") if fee is not None else "not set (the cart stays off)"),
                    "shipping --fee 8.99 --free-over 50 --save, then merge to main"))
        subs = api("GET", "/v2/webhooks/subscriptions?include_disabled=true").get("subscriptions", [])
        mine = [x for x in subs if x.get("notification_url") == WEBHOOK_URL]
        good = bool(mine) and mine[0].get("enabled") and set(WEBHOOK_EVENTS) <= set(mine[0].get("event_types", []))
        out.append((good, "Square order webhook " + ("on, with order and shipping events" if good else "missing or incomplete"), "webhook --save"))
        return out

    def worker_side():
        names = {x["name"] for x in cloudflare("GET", f"/accounts/{CF_ACCOUNT}/workers/scripts/{CF_WORKER}/secrets")}
        live = ENV == "production"
        need = [
            ("SQUARE_TOKEN_LIVE" if live else "SQUARE_TOKEN_SANDBOX", "Square token, so the website can read products and make checkouts"),
            ("POSTMARK_STORE_TOKEN", "store email: order alerts, shipped emails, voice-tools sign-in codes"),
            ("SQUARE_WEBHOOK_KEY_LIVE" if live else "SQUARE_WEBHOOK_KEY_SANDBOX", "webhook signature key, so order alerts are trusted"),
        ]
        return [(n in names, f"Worker secret {n}: {what}", "add it in Cloudflare: Workers & Pages > shop-morales-produce > Settings > Variables and Secrets, type Secret") for n, what in need]

    def database():
        done = {r["name"] for r in cloudflare("POST", f"/accounts/{CF_ACCOUNT}/d1/database/{CF_D1}/query", {"sql": "SELECT name FROM d1_migrations"})[0]["results"]}
        files = sorted(f for f in os.listdir(os.path.join(HERE, "..", "..", "migrations")) if f.endswith(".sql"))
        missing = [f for f in files if f not in done]
        return [(not missing, f"Store database: {len(files) - len(missing)} of {len(files)} table updates applied" + (f" (missing {', '.join(missing)})" if missing else ""),
                 "npx wrangler d1 migrations apply freshforless-store --remote")]

    def website():
        req = urllib.request.Request(SITE + "/api/shop/products", headers={"User-Agent": "Mozilla/5.0 (FreshForLess go-live check)", "Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=30) as r:
            d = json.loads(r.read())
        return [(True if d.get("ready") else "info", f"{SITE.split('//')[1]} cart is " + ("ON" if d.get("ready") else "off (it turns on by itself once the token and shipping price are in)"), "")]

    check("Square", square_side)
    check("Worker secrets", worker_side)
    check("Store database", database)
    check("Website", website)

    print(f"Go-live check ({ENV}):\n")
    for ok, text, todo in rows:
        print(f"  {'-- ' if ok == 'info' else 'OK ' if ok is True else 'TODO' if ok is False else '?? '} {text}" + (f"\n        -> {todo}" if ok is False and todo else ""))
    print("\n  Check by hand: the store's Postmark server has freshforlessnm.com verified (DKIM and Return-Path),")
    print("  and Cloudflare Email Routing sends hello@freshforlessnm.com to the Worker.")
    todo = sum(1 for r in rows if r[0] is False)
    print(f"\n{'Ready to go live.' if not todo else f'{todo} thing(s) left.'}")


# ---------- shipping ----------

def cmd_shipping(args):
    """Flat shipping price per order (and free shipping over a total). Lives in scripts/shop/shipping.json:
    the website reads it, so a change goes live when it is committed and merged to main."""
    allcfg = json.load(open(SHIPPING_PATH))
    cur = allcfg.setdefault(ENV, {})
    fee, free = cur.get("flat_fee_cents"), cur.get("free_over_cents")
    print(f"Shipping now ({ENV}): " + ("not set, so the website cart is off" if fee is None else
          f"{dollars(fee)} per order" + (f", free over {dollars(free)}" if free else ", no free-shipping total")))
    if args.fee is None and args.free_over is None:
        return
    new_fee = fee if args.fee is None else money(args.fee)
    new_free = free if args.free_over is None else (None if str(args.free_over).lower() in ("none", "off", "0") else money(args.free_over))
    print(f"Will change to: {dollars(new_fee)} per order" + (f", free over {dollars(new_free)}" if new_free else ", no free-shipping total"))
    if fee is not None and new_fee < fee:
        print("NOTE the shipping price goes down: ask the owner before saving.")
    if not args.save:
        print("(dry run: add --save to write scripts/shop/shipping.json)")
        return
    cur["flat_fee_cents"], cur["free_over_cents"] = new_fee, new_free
    with open(SHIPPING_PATH, "w") as f:
        json.dump(allcfg, f, indent=2)
        f.write("\n")
    print("DONE saved scripts/shop/shipping.json. It goes live on the website once committed and merged to main.")


def main():
    p = argparse.ArgumentParser(description="Fresh For Less online store tools (Square).")
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("setup", help="create the online location, Website Shop category and website fields")
    s.add_argument("--save", action="store_true")
    sub.add_parser("list", help="list Website Shop products with price and stock")
    s = sub.add_parser("show", help="show one product")
    s.add_argument("product")

    s = sub.add_parser("add", help="add a product")
    s.add_argument("name")
    s.add_argument("--price", required=True)
    s.add_argument("--size", help='e.g. "8 oz bag"')
    s.add_argument("--sku")
    s.add_argument("--stock", type=int)
    s.add_argument("--heat", choices=None)
    s.add_argument("--fulfillment", choices=["ship", "pickup"], default="ship")
    s.add_argument("--description")
    s.add_argument("--slug")
    s.add_argument("--sort", type=int)
    s.add_argument("--featured", action="store_true")
    s.add_argument("--hidden", action="store_true", help="add it without showing it on the website yet")
    s.add_argument("--photo", action="append", help="photo file; repeat for more (first is the main photo)")
    s.add_argument("--save", action="store_true")

    s = sub.add_parser("adopt", help="bring an existing Square item into the Website Shop")
    s.add_argument("item_id")
    for a in ("--name", "--size", "--sku", "--slug", "--heat", "--description"):
        s.add_argument(a)
    s.add_argument("--fulfillment", choices=["ship", "pickup"], default="ship")
    s.add_argument("--sort", type=int)
    s.add_argument("--photo", action="append")
    s.add_argument("--save", action="store_true")

    sub.add_parser("ready", help="go-live checklist: what's done and what's left (changes nothing)")
    s = sub.add_parser("tasks", help="the store's to-do list (changes nothing; close tasks by voice)")
    s.add_argument("--person", help="only this person's (e.g. Paloma)")
    s.add_argument("--all", action="store_true", help="add tasks done in the last 7 days")
    s = sub.add_parser("online-only", help="make a product belong to the online location only (website price separate from the store)")
    s.add_argument("product")
    s.add_argument("--save", action="store_true")
    s = sub.add_parser("set-price", help="change a product's price")
    s.add_argument("product")
    s.add_argument("price")
    s.add_argument("--size")
    s.add_argument("--save", action="store_true")

    s = sub.add_parser("stock", help="set or add stock at the online location")
    s.add_argument("product")
    s.add_argument("mode", choices=["set", "add"])
    s.add_argument("qty", type=int)
    s.add_argument("--size")
    s.add_argument("--save", action="store_true")

    for name in ("hide", "show-on-site"):
        s = sub.add_parser(name, help=f"{'hide' if name == 'hide' else 'show'} a product on the website")
        s.add_argument("product")
        s.add_argument("--save", action="store_true")

    s = sub.add_parser("photo", help="add photos to a product")
    s.add_argument("product")
    s.add_argument("photo", nargs="+")
    s.add_argument("--primary", action="store_true")
    s.add_argument("--save", action="store_true")

    s = sub.add_parser("orders", help="paid website orders to pack, ship or hand over")
    s.add_argument("--all", action="store_true", help="include orders already shipped or picked up")
    s.add_argument("--days", type=int, default=30)
    s.add_argument("--csv", help="write the orders to ship to this file, for Pirate Ship's spreadsheet import")

    s = sub.add_parser("fulfill", help="mark a website order shipped (with tracking) or picked up")
    s.add_argument("order", help="the WEB-... reference")
    s.add_argument("--tracking")
    s.add_argument("--carrier", default="USPS")
    s.add_argument("--save", action="store_true")

    s = sub.add_parser("webhook", help="Square webhook for order alert emails")
    s.add_argument("--save", action="store_true")

    s = sub.add_parser("shipping", help="show or set the flat shipping price per order")
    s.add_argument("--fee", help="flat price per order, e.g. 8.99")
    s.add_argument("--free-over", help="free shipping on orders of at least this much; 'none' to turn off")
    s.add_argument("--save", action="store_true")

    args = p.parse_args()
    try:
        {"setup": cmd_setup, "list": cmd_list, "show": cmd_show, "add": cmd_add, "adopt": cmd_adopt,
         "set-price": cmd_set_price, "online-only": cmd_online_only, "ready": cmd_ready, "tasks": cmd_tasks, "stock": cmd_stock, "photo": cmd_photo, "shipping": cmd_shipping, "orders": cmd_orders, "fulfill": cmd_fulfill, "webhook": cmd_webhook,
         "hide": lambda a: cmd_visibility(a, False), "show-on-site": lambda a: cmd_visibility(a, True)}[args.cmd](args)
    except SquareError as e:
        sys.exit(str(e))


if __name__ == "__main__":
    main()
