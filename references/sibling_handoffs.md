# Sibling Skill Handoffs

Use this routing guide when a specialized Kirby skill handles a sub-phase better than inline implementation. Always verify relative sibling paths match `../../kirby-<skill>/SKILL.md`.

| When This Need Arises | Route To | Purpose |
| :--- | :--- | :--- |
| Audited codebase is an exported Lovable, v0, or Bolt scaffold | [`kirby-ai-builder-hygiene`](../../kirby-ai-builder-hygiene/SKILL.md) | Clean builder attributes, flatten wrapper divs, and consolidate Tailwind/shadcn classes before Mode A modernization |
| Prevent generic AI-Looking UI in Step 4/5 | [`kirby-anti-ai-ui-architect`](../../kirby-anti-ai-ui-architect/SKILL.md) | Enforce intentional visual semantics, craftsmanship, and anti-generic UI invariants |
| WCAG/RNIB contrast & color palette verification in Step 4 | [`kirby-accessible-contrast`](../../kirby-accessible-contrast/SKILL.md) | Verify AA/AAA contrast, CVD safety, and palette tokens |
| Hero typography, conversion hierarchy, and objection demolition | [`kirby-text-first-cro`](../../kirby-text-first-cro/SKILL.md) | Text-first CRO and above-the-fold conversion architecture |
| High-converting sales or service page copy | [`kirby-direct-response-copywriting`](../../kirby-direct-response-copywriting/SKILL.md) | Direct-response copywriting and proof-passage structure |
| Local GBP, NAP parity, and local service site patterns (Step 7/11) | [`kirby-local-seo`](../../kirby-local-seo/SKILL.md) / [`kirby-scrappy-local-launch`](../../kirby-scrappy-local-launch/SKILL.md) | Deep GBP/NAP optimization and low-budget Astro local launch patterns |
| Standalone linkable microsites or aged-domain click magnets | [`kirby-linkable-microsite-factory`](../../kirby-linkable-microsite-factory/SKILL.md) | SSR HTML utility microsites and organic link-magnet builds outside full-site Mode B scope |
| Deep entity/schema/AEO & `llms.txt` empirical guidelines | [`kirby-technical-aeo`](../../kirby-technical-aeo/SKILL.md) | Schema de-escalation, entity graph, and `llms.txt` reality boundaries |
| Deep evidence-backed SEO/AEO opportunity auditing | [`kirby-grounded-seo-auditor`](../../kirby-grounded-seo-auditor/SKILL.md) | GSC/GA4/SERP-grounded audit and 90-day roadmap |
| Prevent nav/header/OpenGraph drift across multi-page static sites | [`kirby-chrome-drift-prevention`](../../kirby-chrome-drift-prevention/SKILL.md) | Lock shared chrome partials, navbar logo link, and `1200x630` decoupled `og:image` across static builds |
| Curated Shorts-free video directories & Firecrawl Alexandria catalogs | `agent-kb` (`kb_get("dev.web.curated_video_directory")`) | 5-stage pipeline (Alexandria, CF Workers cron, anti-doorway rollout, AgentShield, 6-layer monetization) |
| Local blueprint, 8-word shingle gates, GEO/CTR schema & FAQ rules | `agent-kb` (`kb_get("seo.local.location_pages_and_shingling")`, `kb_get("seo.onpage.geo_and_ctr")`) | Canonical ground truth for location pages, non-AJAX FAQs, decoupled `og:image`, and commercial schema bans |
