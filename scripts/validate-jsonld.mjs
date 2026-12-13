#!/usr/bin/env node
// Schema is a claims layer: it may only say what the page visibly says.
//   node validate-jsonld.mjs sites/<slug>
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { strip, norm, jsonLdBlocks } from "./lib/html.mjs";

const BUSINESS_TYPES = /LocalBusiness|HomeAndConstructionBusiness|LandscapeArchitect|GeneralContractor|ProfessionalService|MedicalBusiness|LegalService|FinancialService|HealthAndBeautyBusiness|AutomotiveBusiness|FoodEstablishment|Store/;

const asList = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
const normType = (t) =>
  typeof t === "string"
    ? t.trim().replace(/^https?:\/\/schema\.org\//i, "").replace(/^schema:/i, "")
    : "";
const typesOf = (n) => asList(n?.["@type"]).map(normType).filter(Boolean);

export function validateJsonLd({ html, page, business }) {
  const f = [];
  const nodes = [];
  let graphs = 0;
  for (const raw of jsonLdBlocks(html)) {
    let data;
    try { data = JSON.parse(raw); } catch (e) { f.push(`JSON-LD does not parse: ${e.message}`); continue; }
    if (data["@graph"]) graphs++;
    nodes.push(...(data["@graph"] || [data]));
  }
  if (!nodes.length) return f.length ? f : ["no JSON-LD on the page"];
  if (graphs !== 1) f.push(`${graphs} @graph blocks (want exactly 1)`);
  const types = nodes.flatMap((n) => typesOf(n));
  const has = (t) => types.some((x) => (t instanceof RegExp ? t.test(x) : x === t));
  for (const t of ["WebSite", "WebPage"]) if (!has(t)) f.push(`missing ${t}`);
  if (!has(BUSINESS_TYPES)) f.push("missing LocalBusiness (or a subtype)");
  if (page.url !== "/" && !has("BreadcrumbList")) f.push("missing BreadcrumbList");
  if (page.type === "service" && !has("Service")) f.push("missing Service on a service page");
  if (page.type === "blog") {
    const art = nodes.find((n) => typesOf(n).includes("Article"));
    if (!art) f.push("missing Article on a blog post"); else if (!art.author) f.push("Article has no author");
  }

  const isPureProductNode = (n) => {
    const nt = typesOf(n);
    return nt.length > 0 && nt.every((t) => t === "Product");
  };
  const isProductPage = page?.type === "product";
  const visible = norm(strip(html));
  const canonicalNum = (raw) => {
    const s = norm(String(raw)).replace(/(?<=\d),(?=\d{3}(?!\d))/g, "").trim();
    if (!/^\d+(?:\.\d+)?$/.test(s)) return null;
    const [intPart, decPart = ""] = s.split(".");
    const cleanInt = intPart.replace(/^0+(?=\d)/, "");
    const cleanDec = decPart.replace(/0+$/, "");
    return cleanDec ? `${cleanInt}.${cleanDec}` : cleanInt;
  };
  const visiblePriceText = visible.replace(/(?<=\d),(?=\d{3}(?!\d))/g, "");
  const visibleNumbers = new Set(
    (visiblePriceText.match(/(?<!\d\.)\d+(?:\.\d+)?(?!\.\d)/g) || []).map(canonicalNum).filter(Boolean),
  );

  // Genuine ecommerce Product Offer carve-out: collect @id-only Offer references from pure Product.offers on product pages.
  const isIdRef = (v) =>
    v != null && typeof v === "object" && !Array.isArray(v) && typeof v["@id"] === "string" && Object.keys(v).every((k) => k === "@id");
  const productOfferIds = new Set();
  const matchedProductOfferIds = new Set();
  const collectProductOfferIds = (val) => {
    if (!val || typeof val !== "object") return;
    if (Array.isArray(val)) { for (const item of val) collectProductOfferIds(item); return; }
    if (isProductPage && isPureProductNode(val)) {
      for (const o of asList(val.offers)) {
        if (typeof o === "string") productOfferIds.add(o);
        else if (isIdRef(o)) productOfferIds.add(o["@id"]);
      }
    }
    for (const v of Object.values(val)) collectProductOfferIds(v);
  };
  collectProductOfferIds(nodes);

  const addFailure = (msg) => { if (!f.includes(msg)) f.push(msg); };

  const offerPriceVisible = (offer) => {
    const candidates = [];
    if (offer?.price != null && String(offer.price).trim() !== "") candidates.push(offer.price);
    for (const ps of asList(offer?.priceSpecification)) {
      if (ps && typeof ps === "object" && ps.price != null && String(ps.price).trim() !== "") candidates.push(ps.price);
    }
    if (!candidates.length) return { ok: false, raw: "" };
    for (const rawPrice of candidates) {
      const canon = canonicalNum(rawPrice);
      if (canon != null) {
        if (visibleNumbers.has(canon)) return { ok: true, raw: String(rawPrice) };
      } else {
        const needle = norm(String(rawPrice));
        const re = new RegExp(`(?<!\\d|\\d\\.)${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!\\d|\\.\\d)`);
        if (needle.length > 0 && re.test(visiblePriceText)) return { ok: true, raw: String(rawPrice) };
      }
    }
    return { ok: false, raw: String(candidates[0]) };
  };

  // Recursively walk every JSON-LD object to block AggregateRating, Review, AggregateOffer,
  // and non-Product Offer (including prefixed/IRI types, nested publisher/hasOfferCatalog, and dual-typed nodes).
  const walkBanned = (val, parent, parentKey) => {
    if (!val || typeof val !== "object") return;
    if (Array.isArray(val)) { for (const item of val) walkBanned(item, parent, parentKey); return; }

    const nt = typesOf(val);
    const pureProductOnProductPage = isProductPage && isPureProductNode(val);

    if (nt.includes("AggregateRating") || nt.includes("Review") || val.aggregateRating != null || val.review != null) {
      addFailure("banned AggregateRating/Review on commercial/local page schema");
    }
    if (nt.includes("AggregateOffer")) {
      addFailure("banned AggregateOffer in schema");
    }
    if (val.makesOffer != null) {
      addFailure("banned makesOffer on commercial/local schema (Offer is only allowed via genuine ecommerce Product.offers)");
    }
    if (val.offers != null && !pureProductOnProductPage) {
      addFailure("banned Offer on LocalBusiness/Organization/commercial schema (Offer is only allowed on genuine ecommerce Product pages)");
    }
    const isInlineProductOffer = parent != null && parentKey === "offers" && isPureProductNode(parent) && !isIdRef(val);
    const isLinkedProductOffer = isProductPage && parent == null && typeof val["@id"] === "string" && productOfferIds.has(val["@id"]);
    if (isLinkedProductOffer) matchedProductOfferIds.add(val["@id"]);
    if (nt.includes("Offer") || ((isInlineProductOffer || isLinkedProductOffer) && !nt.includes("AggregateOffer"))) {
      const allowedInline = isProductPage && isInlineProductOffer;
      const allowedLinked = isLinkedProductOffer;
      if (!allowedInline && !allowedLinked) {
        addFailure("banned Offer outside a genuine ecommerce Product page");
      } else if (nt.length > 0 && !nt.includes("Offer")) {
        addFailure("banned non-Offer object in Product.offers");
      } else {
        const vis = offerPriceVisible(val);
        if (!vis.ok) {
          addFailure(`Product Offer price "${vis.raw}" is not visibly stated on the page`);
        }
      }
    }

    for (const [k, v] of Object.entries(val)) walkBanned(v, val, k);
  };

  for (const n of nodes) {
    const nt = typesOf(n);
    if (nt.includes("FAQPage")) for (const q of n.mainEntity || []) {
      if (!visible.includes(norm(q.name))) f.push(`FAQ question in schema but not on the page: "${q.name.slice(0, 50)}"`);
      if (!visible.includes(norm(q.acceptedAnswer?.text || ""))) f.push(`FAQ answer in schema but not on the page: "${q.name.slice(0, 50)}"`);
    }
    walkBanned(n, null, null);
    if (n.telephone && n.telephone !== business.phone) f.push(`telephone "${n.telephone}" differs from business phone "${business.phone}"`);
  }
  for (const id of productOfferIds) {
    if (!matchedProductOfferIds.has(id)) addFailure(`Product Offer reference "${id}" does not resolve to an Offer node in @graph`);
  }
  return f;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const siteDir = process.argv[2];
  const site = JSON.parse(fs.readFileSync(path.join(siteDir, "site/src/data/site.json"), "utf8"));
  let n = 0;
  for (const page of site.pages) {
    const file = path.join(siteDir, "site/dist", page.file);
    if (!fs.existsSync(file)) { console.log(`FAIL ${page.url}: not built`); n++; continue; }
    for (const m of validateJsonLd({ html: fs.readFileSync(file, "utf8"), page, business: site.business })) { console.log(`FAIL ${page.url}: ${m}`); n++; }
  }
  console.log(n ? `\n${n} failure(s)` : `schema valid on all ${site.pages.length} pages`);
  process.exit(n ? 1 : 0);
}
