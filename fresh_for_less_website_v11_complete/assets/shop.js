// Fresh For Less online cart. Products, prices and stock come from /api/shop/products (Square).
// If the shop isn't connected, nothing here runs and the page keeps its plain "Buy" link.
(function () {
  "use strict";

  var CART_KEY = "ffl-cart-v1";
  // The same script runs on /shop/ and /es/shop/: t(english, spanish) picks the page's language.
  var ES = document.documentElement.lang === "es";
  function t(en, es) { return ES ? es : en; }
  var HEAT_ES = { Mild: "suave", Medium: "medio", Hot: "picoso", "Extra hot": "muy picoso" };
  var shop = null; // response of /api/shop/products
  var byVariation = {}; // variation id -> { product, variation }
  var cart = loadCart(); // { mode, items: { variationId: qty }, delivery }

  var $ = function (sel, root) { return (root || document).querySelector(sel); };
  var $$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };

  function money(cents) { return "$" + (cents / 100).toFixed(2); }

  function loadCart() {
    try {
      var c = JSON.parse(localStorage.getItem(CART_KEY) || "null");
      if (c && typeof c.items === "object") return c;
    } catch (e) {}
    return { mode: null, items: {}, delivery: null };
  }
  function saveCart() {
    try { localStorage.setItem(CART_KEY, JSON.stringify(cart)); } catch (e) {}
  }
  function cartCount() {
    return Object.keys(cart.items).reduce(function (n, id) { return n + cart.items[id]; }, 0);
  }
  function label(p, v) { return v.name && p.variations.length > 1 ? p.name + " (" + v.name + ")" : p.name; }
  function announce(text) {
    var s = $("#cart-status");
    if (s) { s.textContent = ""; setTimeout(function () { s.textContent = text; }, 50); }
  }

  // Product photo galleries: a thumbnail button shows its photo in the big frame.
  document.addEventListener("click", function (e) {
    var t = e.target.closest && e.target.closest("[data-thumb]");
    var main = t && $("[data-gallery-main]");
    if (main) main.src = t.getAttribute("data-thumb");
  });

  fetch("/api/shop/products", { headers: { Accept: "application/json" } })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (data) { if (data && data.ready) start(data); })
    .catch(function () {});

  function start(data) {
    shop = data;
    data.products.forEach(function (p) {
      p.variations.forEach(function (v) { byVariation[v.id] = { product: p, variation: v }; });
    });
    // A cart saved against the other Square account (test vs live) or with products no longer sold is cleaned up.
    if (cart.mode !== data.mode) cart = { mode: data.mode, items: {}, delivery: null };
    Object.keys(cart.items).forEach(function (id) {
      var hit = byVariation[id];
      if (!hit || hit.variation.stock < 1) delete cart.items[id];
      else cart.items[id] = Math.min(cart.items[id], hit.variation.stock);
    });
    saveCart();

    var shown = {};
    $$("[data-product-slug]").forEach(function (el) {
      var p = data.products.find(function (x) { return x.slug === el.getAttribute("data-product-slug"); });
      if (p) { shown[p.slug] = true; upgradeStatic(el, p); }
    });
    var more = data.products.filter(function (p) { return !shown[p.slug]; });
    if (more.length && $("#shop-more")) {
      var grid = $("[data-product-grid]");
      more.forEach(function (p) { grid.appendChild(card(p)); });
      $("#shop-more").hidden = false;
    }

    var s = data.shipping;
    var shipText = money(s.fee_cents) + t(" per order", " por pedido") + (s.free_over_cents ? t(", free over ", ", gratis en pedidos de más de ") + money(s.free_over_cents) : "");
    var noteText = " (" + money(s.fee_cents) + (s.free_over_cents ? t(", free on orders over ", ", gratis en pedidos de más de ") + money(s.free_over_cents) : "") + ")";
    $$("[data-ship-price]").forEach(function (el) { el.textContent = noteText; });
    var opt = $("[data-ship-option]");
    if (opt) opt.textContent = "USPS, " + shipText;

    setupCart();
    renderCart();
  }

  // The hand-built product block at the top of the page: live price, stock and an Add to Cart button.
  function upgradeStatic(el, p) {
    var select = $("[data-product-variation]", el);
    var current = function () {
      return (select && p.variations.find(function (v) { return v.id === select.value; })) || p.variations[0];
    };
    var price = $("[data-price]", el);
    var badge = $("[data-stock-badge]", el);
    var link = $("[data-buy]", el);
    var btn = null;
    if (link) {
      btn = document.createElement("button");
      btn.type = "button";
      btn.className = link.className + " disabled:bg-stone-400";
      btn.setAttribute("data-add", "");
      var icon = link.querySelector("svg");
      if (icon) btn.appendChild(icon.cloneNode(true));
      btn.appendChild(document.createTextNode(""));
      wireAdd(btn, p, current);
      link.replaceWith(btn);
    }
    var refresh = function () {
      var v = current();
      if (price) price.textContent = money(v.price_cents);
      if (badge) badge.innerHTML = v.stock > 0 ? (p.fulfillment === "ship" ? t("In Stock &bull; Ready to Ship", "Disponible &bull; Listo para Enviar") : t("In Stock &bull; Store Pickup", "Disponible &bull; Recoger en la Tienda")) : t("Sold Out", "Agotado");
      if (btn) {
        btn.disabled = v.stock < 1;
        btn.lastChild.textContent = v.stock < 1 ? t(" Sold Out", " Agotado") : t(" Add to Cart (", " Agregar al Carrito (") + money(v.price_cents) + ")";
      }
    };
    if (select) select.addEventListener("change", refresh);
    refresh();
  }

  function card(p) {
    var node = $("#tpl-product").content.firstElementChild.cloneNode(true);
    var img = $("[data-product-img]", node);
    if (p.images.length) { img.src = p.images[0].url; img.alt = p.images[0].alt || p.name; }
    else img.parentNode.remove();
    var link = $("[data-product-link]", node);
    link.textContent = p.name;
    link.href = (ES ? "/es/shop/" : "/shop/") + encodeURIComponent(p.slug) + "/";
    $("[data-product-desc]", node).textContent = p.description;
    if (p.heat) { var h = $("[data-product-heat]", node); h.textContent = ES ? "picor " + (HEAT_ES[p.heat] || p.heat) : p.heat + " heat"; h.hidden = false; }
    if (p.fulfillment === "pickup") $("[data-product-pickup]", node).hidden = false;
    var select = $("[data-product-variation]", node);
    if (p.variations.length > 1) {
      p.variations.forEach(function (v) {
        var o = document.createElement("option");
        o.value = v.id;
        o.textContent = v.name + " - " + money(v.price_cents) + (v.stock > 0 ? "" : t(" (sold out)", " (agotado)"));
        select.appendChild(o);
      });
      select.hidden = false;
    }
    var current = function () {
      return p.variations.find(function (v) { return v.id === select.value; }) || p.variations[0];
    };
    var price = $("[data-price]", node);
    var btn = $("[data-add]", node);
    var refresh = function () {
      var v = current();
      price.textContent = money(v.price_cents);
      btn.disabled = v.stock < 1;
      btn.textContent = v.stock < 1 ? t("Sold Out", "Agotado") : t("Add to Cart", "Agregar al Carrito");
    };
    select.addEventListener("change", refresh);
    refresh();
    wireAdd(btn, p, current);
    return node;
  }

  function wireAdd(btn, p, current) {
    btn.addEventListener("click", function () {
      var v = current();
      var have = cart.items[v.id] || 0;
      if (have >= v.stock) {
        announce(t("We only have " + v.stock + " of " + label(p, v) + ".", "Solo tenemos " + v.stock + " de " + label(p, v) + "."));
        openCart();
        return;
      }
      cart.items[v.id] = have + 1;
      saveCart();
      renderCart();
      announce(label(p, v) + t(" added to your cart.", " se agregó a su carrito."));
      openCart();
    });
  }

  function setupCart() {
    var dlg = $("#cart");
    $("#cart-open").addEventListener("click", openCart);
    $("[data-cart-close]").addEventListener("click", function () { dlg.close(); });
    dlg.addEventListener("click", function (e) { if (e.target === dlg) dlg.close(); });
    $$("input[name=delivery]").forEach(function (r) {
      r.addEventListener("change", function () { cart.delivery = r.value; $("[data-cart-error]").textContent = ""; saveCart(); renderCart(); });
    });
    $("[data-cart-checkout]").addEventListener("click", checkout);
  }

  function openCart() {
    var dlg = $("#cart");
    if (dlg && !dlg.open) dlg.showModal();
  }

  function lines() {
    return Object.keys(cart.items).filter(function (id) { return byVariation[id]; }).map(function (id) {
      return { id: id, qty: cart.items[id], product: byVariation[id].product, variation: byVariation[id].variation };
    });
  }

  function renderCart() {
    var ls = lines();
    var count = cartCount();
    var openBtn = $("#cart-open");
    openBtn.classList.toggle("hidden", count === 0); // a class, not the hidden attribute: "flex" would override it
    $("[data-cart-count]").textContent = count;
    openBtn.setAttribute("aria-label", t("Open cart, ", "Abrir carrito, ") + count + (count === 1 ? t(" item", " artículo") : t(" items", " artículos")));

    var list = $("[data-cart-lines]");
    list.textContent = "";
    var tpl = $("#tpl-cart-line");
    var subtotal = 0;
    var pickupOnly = [];
    ls.forEach(function (l) {
      var li = tpl.content.firstElementChild.cloneNode(true);
      var img = $("[data-line-img]", li);
      if (l.product.images.length) img.src = l.product.images[0].url; else img.remove();
      $("[data-line-name]", li).textContent = label(l.product, l.variation);
      $("[data-line-price]", li).textContent = money(l.variation.price_cents) + t(" each", " c/u");
      if (l.product.fulfillment === "pickup") { $("[data-line-note]", li).textContent = t("Store pickup only", "Solo para recoger en la tienda"); pickupOnly.push(l); }
      $("[data-line-qty]", li).textContent = l.qty;
      var name = label(l.product, l.variation);
      var minus = $("[data-line-minus]", li);
      var plus = $("[data-line-plus]", li);
      minus.setAttribute("aria-label", (l.qty === 1 ? t("Remove ", "Quitar ") : t("One less ", "Uno menos de ")) + name);
      plus.setAttribute("aria-label", t("One more ", "Uno más de ") + name);
      plus.disabled = l.qty >= l.variation.stock;
      minus.addEventListener("click", function () { change(l.id, -1); });
      plus.addEventListener("click", function () { change(l.id, 1); });
      list.appendChild(li);
      subtotal += l.variation.price_cents * l.qty;
    });

    $("[data-cart-empty]").hidden = ls.length > 0;
    $("[data-cart-delivery]").hidden = ls.length === 0;
    var shipRadio = $("input[name=delivery][value=ship]");
    var pickRadio = $("input[name=delivery][value=pickup]");
    shipRadio.disabled = pickupOnly.length > 0;
    if (pickupOnly.length && cart.delivery === "ship") cart.delivery = "pickup";
    shipRadio.checked = cart.delivery === "ship";
    pickRadio.checked = cart.delivery === "pickup";
    var shipOpt = $("[data-ship-option]");
    if (pickupOnly.length) shipOpt.textContent = t("Not available: ", "No disponible: ") + label(pickupOnly[0].product, pickupOnly[0].variation) + t(" is store pickup only", " es solo para recoger en la tienda");

    var s = shop.shipping;
    var shipping = null;
    if (cart.delivery === "pickup") shipping = 0;
    if (cart.delivery === "ship") shipping = s.free_over_cents && subtotal >= s.free_over_cents ? 0 : s.fee_cents;
    $("[data-cart-subtotal]").textContent = money(subtotal);
    $("[data-cart-shipping]").textContent = shipping === null ? t("Choose above", "Elija arriba") : shipping === 0 ? (cart.delivery === "pickup" ? t("Free (pickup)", "Gratis (recoger)") : t("Free", "Gratis")) : money(shipping);
    $("[data-cart-total]").textContent = money(subtotal + (shipping || 0));
    $("[data-cart-checkout]").disabled = ls.length === 0;
    $("[data-cart-checkout]").hidden = ls.length === 0;
  }

  function change(id, delta) {
    var hit = byVariation[id];
    var q = (cart.items[id] || 0) + delta;
    if (q <= 0) delete cart.items[id];
    else cart.items[id] = Math.min(q, hit.variation.stock);
    saveCart();
    renderCart();
    var after = cart.items[id] || 0;
    announce(after ? label(hit.product, hit.variation) + ": " + after + t(" in cart.", " en el carrito.") : label(hit.product, hit.variation) + t(" removed.", " se quitó."));
    var target = $("[data-cart-lines] li button");
    if (!after && target) target.focus();
  }

  function checkout() {
    var err = $("[data-cart-error]");
    err.textContent = "";
    if (!cart.delivery) { err.textContent = t("Please choose shipping or store pickup.", "Por favor elija envío o recoger en la tienda."); return; }
    var btn = $("[data-cart-checkout]");
    btn.disabled = true;
    btn.textContent = t("Starting checkout...", "Iniciando el pago...");
    var items = lines().map(function (l) { return { variation_id: l.id, quantity: l.qty }; });
    fetch("/api/shop/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ items: items, delivery: cart.delivery, lang: ES ? "es" : "en" }),
    })
      .then(function (r) { return r.json().catch(function () { return {}; }); })
      .then(function (d) {
        if (d.url) { window.location.href = d.url; return; }
        if (d.variation_id && typeof d.stock === "number" && byVariation[d.variation_id]) {
          byVariation[d.variation_id].variation.stock = d.stock;
          if (d.stock < 1) delete cart.items[d.variation_id];
          else cart.items[d.variation_id] = Math.min(cart.items[d.variation_id] || 0, d.stock);
          saveCart();
          renderCart();
        }
        throw new Error(d.error || t("We couldn't start checkout. Please try again, or call (505) 717-5380.", "No pudimos iniciar el pago. Intente de nuevo o llame al (505) 717-5380."));
      })
      .catch(function (e) {
        err.textContent = e.message && e.message.indexOf("fetch") === -1 ? e.message : t("We couldn't reach checkout. Please check your connection and try again.", "No pudimos conectar con el pago. Revise su conexión e intente de nuevo.");
        btn.disabled = false;
        btn.textContent = t("Check Out Securely with Square", "Pagar de Forma Segura con Square");
      });
  }
})();
