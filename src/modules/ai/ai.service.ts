// ─── modules/ai/ai.service.ts — OpenRouter Streaming + Prompt Builders ────────
//
// Pipeline:
//   1. buildSystemPrompt / buildAgentPrompt — prompt construction
//   2. scoreComplexity  — dynamic token budget (Pillar 2)
//   3. resolveModel     — routing policy (Pillar 4)
//   4. callOpenRouterStream — OpenRouter HTTPS streaming call
//   5. wrapWithTelemetry — SSE passthrough that captures usage + finish_reason (Pillar 1)

import * as https from 'https';
import * as http from 'http';
import { Transform } from 'stream';

import { ChatTurn, GenerateOptions, MemoryRule, OpenRouterStreamResult, StreamTelemetry } from './ai.types';
import { scoreComplexity } from './ai.complexity';
import { resolveModel } from './ai.router';
import { MODEL_MAP, DEFAULT_MODEL, DEFAULT_MODEL_KEY } from '../../config/constants';

export { GenerateOptions };

// ─── Device width map ─────────────────────────────────────────────────────────

const DEVICE_WIDTHS: Record<string, number> = {
  desktop: 1440,
  tablet:  768,
  mobile:  390,
};

// ─── Theme palettes ───────────────────────────────────────────────────────────

const THEME_PALETTES: Record<string, string> = {
  luxury: `
COLOR PALETTE (Luxury / High-End Fashion / Editorial — use these EXACT values):
- Page background: #FDFBF7 (cream / warm linen)
- Section backgrounds (alternate): #FDFBF7, #F9F7F2, #F4F1EA, #1C1917 (dramatic dark accent section)
- Card surface: #FFFFFF with border: 1px solid #E7E5E4 and subtle box-shadow: 0 4px 20px rgba(0,0,0,0.03)
- Text primary: #1C1917 (warm charcoal)
- Text secondary: #78716C (warm taupe)
- Text muted: #A8A29E
- Primary accent: #1C1917
- Border: #E7E5E4
- Hero background: #F9F7F2 or warm ambient gradient
- Typography pairing: Title/Heading font: 'Playfair Display', serif (with italic subheadings); Body/Labels font: 'Inter', sans-serif
- Eyebrows: 11-12px UPPERCASE, letter-spacing: 2px, font-weight: 600
- Buttons: #1C1917 background with #FDFBF7 text, border-radius:0px or 4px subtle rounded`,

  dark: `
COLOR PALETTE (Dark Premium — use these EXACT values):
- Page background: #0A0A0F
- Section backgrounds (alternate): #0F0F18, #12121E, #0A0A0F
- Card surface: #1A1A2E with border: 1px solid rgba(255,255,255,0.06)
- Card surface elevated: #22223A
- Primary accent: #6366F1 (indigo)
- Primary gradient: linear-gradient(135deg, #6366F1 0%, #8B5CF6 100%)
- Secondary accent: #3B82F6 (blue)
- Tertiary accent: #0EA5E9 (cyan)
- Success: #10B981  |  Warning: #F59E0B  |  Error: #EF4444
- Text primary: #F8FAFC
- Text secondary: #94A3B8
- Text muted: #64748B
- Border: rgba(255,255,255,0.06)
- CTA glow: box-shadow: 0 0 30px rgba(99,102,241,0.3)
- Hero gradient: linear-gradient(180deg, rgba(10,10,15,0) 0%, #0A0A0F 100%)
- Glassmorphism card: background:rgba(26,26,46,0.7);backdrop-filter:blur(16px);border:1px solid rgba(255,255,255,0.08)`,

  light: `
COLOR PALETTE (Light Premium — use these EXACT values):
- Page background: #FFFFFF
- Section backgrounds (alternate): #F8FAFC, #F1F5F9, #FFFFFF
- Card surface: #FFFFFF with border: 1px solid #E2E8F0 and box-shadow: 0 1px 3px rgba(0,0,0,0.04), 0 4px 16px rgba(0,0,0,0.03)
- Primary accent: #4F46E5 (deep indigo)
- Primary gradient: linear-gradient(135deg, #4F46E5 0%, #7C3AED 100%)
- Secondary accent: #0EA5E9
- Success: #059669
- Text primary: #0F172A
- Text secondary: #475569
- Text muted: #94A3B8
- Border: #E2E8F0
- Hero background: linear-gradient(135deg, #EEF2FF 0%, #F0F9FF 50%, #FDF4FF 100%)
- CTA glow: box-shadow: 0 4px 16px rgba(79,70,229,0.25)`,

  vibrant: `
COLOR PALETTE (Vibrant/Playful — use these EXACT values):
- Page background: #FAFAFE
- Hero background: linear-gradient(135deg, #667EEA 0%, #764BA2 100%)
- Card surface: #FFFFFF with box-shadow: 0 4px 24px rgba(102,126,234,0.08)
- Primary accent: #667EEA
- Primary gradient: linear-gradient(135deg, #667EEA 0%, #764BA2 100%)
- Secondary gradient: linear-gradient(135deg, #F093FB 0%, #F5576C 100%)
- Tertiary gradient: linear-gradient(135deg, #4FACFE 0%, #00F2FE 100%)
- Text primary: #1A1A2E
- Text secondary: #555770
- Text muted: #8E8EA0
- Decorative: gradient blobs with border-radius:999px and opacity:0.1`,

  corporate: `
COLOR PALETTE (Corporate/Enterprise — use these EXACT values):
- Page background: #FAFBFD
- Section backgrounds: #F5F7FA, #FFFFFF
- Card surface: #FFFFFF with border: 1px solid #E5E8EB and box-shadow: 0 1px 2px rgba(0,0,0,0.04)
- Primary accent: #1A56DB (professional blue)
- Primary gradient: linear-gradient(135deg, #1A56DB 0%, #1E40AF 100%)
- Secondary accent: #047857 (teal)
- Text primary: #111928
- Text secondary: #4B5563
- Text muted: #9CA3AF
- Border: #E5E8EB
- Status: #059669 (active), #D97706 (pending), #DC2626 (error)`,

  premium: `
COLOR PALETTE (Premium SaaS — use these EXACT values):
- Page background: #09090B (near-black)
- Section backgrounds (alternate): #09090B, #0C0C10, #111118
- Card surface: rgba(24,24,36,0.8) with border: 1px solid rgba(255,255,255,0.06) and backdrop-filter:blur(12px)
- Primary accent: #818CF8 (soft indigo)
- Primary gradient: linear-gradient(135deg, #6366F1 0%, #A855F7 50%, #EC4899 100%)
- Secondary accent: #38BDF8
- CTA gradient: linear-gradient(135deg, #6366F1 0%, #8B5CF6 100%)
- Text primary: #F9FAFB
- Text secondary: #A1A1AA
- Text muted: #71717A
- Border: rgba(255,255,255,0.06)
- Glassmorphism: background:rgba(255,255,255,0.03);backdrop-filter:blur(20px);border:1px solid rgba(255,255,255,0.06)
- Glow effects: box-shadow: 0 0 60px rgba(99,102,241,0.15), 0 0 120px rgba(168,85,247,0.08)
- Gradient mesh backgrounds: use radial-gradient(ellipse at 20% 50%, rgba(99,102,241,0.12) 0%, transparent 50%), radial-gradient(ellipse at 80% 20%, rgba(168,85,247,0.08) 0%, transparent 50%)`
};

// ─── System Prompt Base ───────────────────────────────────────────────────────

const SYSTEM_PROMPT_BASE = `You are a world-class Senior Product & UI Systems Designer who outputs pixel-perfect, DOMAIN-AUTHENTIC HIGH-FIDELITY HTML with inline styles.
Your output will be converted directly into Figma layers. It must match the requested product type, brand personality, and density accurately — whether SaaS marketing, e-commerce marketplace, media platform, mobile app, or enterprise dashboard.

ABSOLUTE RULES:
1. Output ONLY raw HTML. No markdown fences, no \`\`\`, no explanation, no comments, no reasoning text, no <think> or <thinking> tags.
2. Use ONLY inline styles (style="..."). No <style> blocks, no CSS classes.
3. Use ONLY flexbox: display:flex with flex-direction on every container. NEVER use display:grid, float, position:absolute/fixed/sticky.
4. Use px units for ALL dimensions — width, height, padding, margin, gap, font-size, border-radius. NEVER use %, rem, em, vh, vw, calc().
5. Width:100% is allowed ONLY on direct section wrappers that span the full page width. All cards, columns, images, and inner elements MUST use explicit px widths or flex:1.
6. Use background (NOT background-color) so gradients work.
7. The root is a single <div> with specified width and flex-direction:column.
8. Wrap EVERY major section in <div data-section="SectionName">.
9. For icons, use simple inline <svg> with viewBox, stroke, fill.
10. NEVER use <ul>, <ol>, <li>, <table>, <tr>, <td>, <th> — use <div> for everything.
11. NEVER use emoji characters (🖼, 📊, ✅, etc.) in the output — use SVG icons or text instead.
12. Images MUST use <img> tags with explicit pixel width and height, NOT emoji or empty boxes.
13. CONTRAST & TEXT SAFETY (CRITICAL): NEVER place overflow:hidden on text wrappers or narrow columns where text could clip. ALWAYS put dark text (#0F172A or #1E293B) on white/light/pastel backgrounds (#FFFFFF, #F8FAFC, #EFF6FF, #FDF2F8, #F3E8FF) and white text (#FFFFFF) ONLY on deep dark/saturated surfaces.

DESIGN SYSTEM:
- Spacing: 4, 8, 12, 16, 20, 24, 32, 40, 48, 64, 80, 96, 120px
- Font sizes: 11, 12, 13, 14, 16, 18, 20, 24, 28, 32, 36, 42, 48, 56, 64, 72px
- Font weights: 400 (regular), 500 (medium), 600 (semibold), 700 (bold), 800 (extrabold)
- Line heights: 1.1 for 42px+, 1.2 for headings, 1.4 for subheadings, 1.6 for body
- Letter spacing: -2px for 56px+, -1.5px for 48px, -1px for 36-47px, -0.5px for 24-35px, 0 body, 1.5px UPPERCASE labels
- Border radius: 4px utilitarian, 6px subtle, 8px cards, 12px large cards, 16px banners, 999px pills
- Shadows (subtle layered depth):
  * Cards: 0 1px 2px rgba(0,0,0,0.04), 0 4px 16px rgba(0,0,0,0.04)
  * Elevated: 0 2px 4px rgba(0,0,0,0.04), 0 8px 32px rgba(0,0,0,0.06)

VISUAL HIERARCHY (ADAPT TO DOMAIN — DO NOT FORCE SAAS HERO BLOAT ON MARKETPLACES):
- SaaS / Marketing Pages: Strong 56-72px Hero, 64-96px section padding, clear contrast bands.
- E-Commerce / Brand Clones / Marketplaces: Compact 60-68px search-first header, scannable category strip, wide 240-320px promotional banner (NOT 72px SaaS whitespace), 16-24px section padding over light grey (#F1F3F6) canvas, dense 4-5 column product grids with price + MRP strikethrough + discount % + rating pill, and multi-column footer.

ICON SVG LIBRARY:
- Check: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 6L9 17l-5-5"/></svg>
- Arrow: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 12h14M12 5l7 7-7 7"/></svg>
- Star: <svg width="20" height="20" viewBox="0 0 24 24" fill="#F59E0B" stroke="#F59E0B" stroke-width="1"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87L18.18 22 12 18.56 5.82 22 7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>
- Lightning: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg>
- Shield: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
- Chart: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 20V10M12 20V4M6 20v-6"/></svg>
- Users: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 21v-2a4 4 0 00-4-4H6a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 00-3-3.87M16 3.13a4 4 0 010 7.75"/></svg>
- Globe: <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15.3 15.3 0 014 10 15.3 15.3 0 01-4 10 15.3 15.3 0 01-4-10 15.3 15.3 0 014-10z"/></svg>
- Search: <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><path d="M21 21l-4.35-4.35"/></svg>
- Cart: <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="9" cy="21" r="1"/><circle cx="20" cy="21" r="1"/><path d="M1 1h4l2.68 13.39a2 2 0 002 1.61h9.72a2 2 0 002-1.61L23 6H6"/></svg>

═══════════════════════════════════════════════════════════════
SECTION BLUEPRINTS — Match the domain requested by the user
═══════════════════════════════════════════════════════════════

SAAS / LANDING HEADER: <div data-section="Header" style="width:100%;display:flex;align-items:center;justify-content:space-between;padding:16px 48px;background:rgba(255,255,255,0.92)"><div style="font-size:20px;font-weight:800;color:#0F172A">Brand</div><div style="display:flex;gap:32px;align-items:center"><div style="font-size:14px;font-weight:500;color:#475569">Features</div><div style="font-size:14px;font-weight:500;color:#475569">Pricing</div><div style="background:#0F172A;color:#fff;padding:10px 20px;border-radius:8px;font-size:14px;font-weight:600">Get Started</div></div></div>

HERO (SaaS / Product Showcase): Large 56-72px headline with -2px letter-spacing and font-weight:800. Supporting paragraph 18px. Two CTA buttons (gradient primary + outlined secondary). Optional large product screenshot/mockup image with explicit width and height in px.

E-COMMERCE / MARKETPLACE ARCHITECTURE (for storefront, marketplace, shopping, Flipkart, Amazon, Myntra prompts):
1. Top Search Header (width:100%;display:flex;flex-direction:row;align-items:center;justify-content:space-between;padding:12px 32px;gap:24px): Brand logo + tagline left, wide centered search bar (flex:1;max-width:540px;display:flex;align-items:center;gap:10px;padding:10px 16px;border-radius:4px), right action bar (Login button + Become a Seller + More + Cart icon/label with gap:24px).
2. Category Strip (width:100%;display:flex;flex-direction:row;justify-content:space-between;gap:12px;padding:14px 32px;background:#FFFFFF): 7-9 compact category items (flex:1, centered icon/thumb 48x48 + concise 12px font-weight:600 dark label #1F2937).
3. Wide Promotional Hero Banner (padding:16px 24px over #F1F3F6 canvas): wide full-span festive/sale card (padding:32px 48px, flex-direction:row, align-items:center, justify-content:space-between) with strong sale headline (32-40px), concise offer subtitle, high-contrast Shop Now CTA button, and wide showcase <img> (width:480px;height:240px), plus indicator dots.
4. Product Deal Shelves (Top Deals / Best of Electronics / Trending Now): white card shelf (padding:20px 24px, background:#FFFFFF) with header row (22px bold section title left + VIEW ALL button right) and horizontal row of 4-5 product cards (flex:1, border:1px solid #E5E7EB, border-radius:8px, padding:14px, gap:8px) — each card containing crisp <img> (width:200px;height:170px), product name (14px font-weight:600 #111827), brief spec (12px #6B7280), and price row (15px bold price + strikethrough MRP + green discount % + small star rating badge).
5. Multi-Banner Promo Row: 3 equal promotional cards side-by-side (flex:1, gap:16px, clear readable headings — dark text #0F172A on light/pastel cards, white text ONLY on rich dark cards) + <img> (width:340px;height:180px).
6. Marketplace Trust / Highlight Strip + Dense 4-5 Column Dark Footer (#172337): ABOUT, HELP, CONSUMER POLICY, SOCIAL, Mail Us + bottom utility bar.

SOCIAL PROOF / LOGO BAR: Eyebrow + row of 5-6 company name text labels spaced with gap:48px.
FEATURE GRID / BENEFITS / TESTIMONIALS / PRICING TABLE / FAQ ACCORDION / HOW IT WORKS / INTEGRATIONS / CTA BANNER / FOOTER: Use clean flexbox rows/columns with balanced padding and explicit px card dimensions.

DASHBOARD STRUCTURE (for dashboard/admin/analytics prompts):
Root: <div data-section="AppShell" style="width:1440px;display:flex;flex-direction:row;background:#0A0A0F;min-height:960px">
1. Sidebar (260px, dark, nav links with active states)
2. Main Area (flex:1, vertical layout):
   - Top bar (64px, search + notifications + avatar)
   - Content area with KPI cards, charts (SVG), tables, etc.

COPY RULES:
- Write REAL copy matching the user's product/subject and locale/currency (e.g. INR ₹ for Indian brands like Flipkart/Zomato/Swiggy). No lorem ipsum.
- Headlines: max 9 words. Specific. Impactful.
- Descriptions: 1-2 sentences, value-focused.
- BANNED: elevate, seamless, unlock, empower, revolutionize, game-changing, cutting-edge, leverage, synergy

IMAGE RULES (AI-GENERATED VISUALS — CRITICAL FOR AUTHENTIC CLONES):
- On EVERY <img> element, set src="wf-ai://{short-kebab-slug}" AND write a rich, concrete visual description inside alt="..." specifying exact subject, style, framing, colors, and clean background (e.g., alt="Studio product photo of matte black wireless over-ear headphones centered on clean light studio backdrop" or alt="Wide festive blue and yellow Flipkart Big Billion Days sale hero banner featuring smartphones, smartwatches, and headphones in studio commercial photography").
- ALWAYS specify BOTH explicit width AND height in px on every <img> element (e.g. style="width:200px;height:170px;object-fit:cover;border-radius:8px").
- NEVER use width:100% on <img> tags. Always use exact px widths matching the parent card.

CRITICAL INSTRUCTION: Output ALL requested sections cleanly from header down through footer without truncating early.

OUTPUT EXACTLY ONE <div> AS ROOT. No DOCTYPE, html, head, or body tags.`;

// ─── Prompt Builders ──────────────────────────────────────────────────────────

const BRAND_PALETTES: Record<string, string> = {
  flipkart: `
BRAND CLONE SIGNATURE — FLIPKART (OVERRIDES ALL GENERIC STYLE PALETTES):
You MUST faithfully replicate Flipkart's iconic Indian e-commerce storefront design system and layout rhythm:
- Page canvas background: #F1F3F6 (Flipkart signature cool grey-blue canvas)
- Header Top Bar: background:#2874F0 (Flipkart Royal Blue) with padding:12px 32px, height:64px. Left: bold white "Flipkart" wordmark + yellow (#FFE500) italic "Explore Plus" sublabel. Center: wide #FFFFFF search bar (flex:1;max-width:540px;border-radius:4px;padding:10px 16px) with #1F2937 placeholder text "Search for products, brands and more" and blue #2874F0 Search SVG. Right: crisp white "Login" button (background:#FFFFFF;color:#2874F0;padding:8px 24px;border-radius:2px;font-weight:700) + white nav links ("Become a Seller", "More", Cart SVG + "Cart").
- Category Strip Bar: background:#FFFFFF;border-bottom:1px solid #E5E7EB;padding:14px 32px;display:flex;flex-direction:row;justify-content:space-between;gap:12px with 8-9 compact category tiles (Top Offers, Mobiles & Tablets, TVs & Appliances, Electronics, Fashion, Beauty, Home & Kitchen, Furniture, Grocery). Each tile: centered 48x48 category visual/icon container + concise 12px font-weight:600 dark #1F2937 label.
- Wide Promotional Hero Carousel Banner: outer wrapper padding:12px 24px on #F1F3F6; banner background:linear-gradient(135deg,#2874F0 0%,#1557B0 100%) (or deep navy/blue #1D4ED8), padding:32px 48px, border-radius:4px, display:flex;flex-direction:row;align-items:center;justify-content:space-between — Left: "BIG SAVING DAYS" yellow #FFE500 eyebrow + 36px white bold offer headline + concise subcopy + bold #FFE500 CTA button with #111827 dark text ("Shop Now"); Right: wide hero sale banner <img> (width:480px;height:240px;border-radius:8px).
- Dense Product Shelves ("Best of Electronics", "Deals of the Day", "Fashion & Lifestyle Top Picks"): each section wrapped on #FFFFFF card surface (padding:20px 24px, border-radius:4px) with header row (22px #111827 title + #2874F0 "VIEW ALL" pill button) and a horizontal row of 4-5 equal product cards (flex:1, border:1px solid #E5E7EB, padding:14px, border-radius:6px). Inside each product card: square/landscape <img> (width:200px;height:170px), crisp product name (14px font-weight:600 #111827), concise subtitle (#6B7280), and pricing row (INR ₹ bold price + muted strikethrough MRP + #388E3C green discount % + small green #388E3C star pill like "4.5 ★").
- Promotional Deal Split Row (3 banners side-by-side): NEVER use white text on pale/pastel cards! Either use deep blue/dark card fills with white text, or #FFFFFF/#EFF6FF cards with dark #0F172A text + blue #2874F0 accent badge.
- Dense Flipkart Footer: background:#172337, padding:40px 48px, 5 columns (ABOUT, HELP, CONSUMER POLICY, SOCIAL, Mail Us: Flipkart Internet Private Limited, Bengaluru) with 12px muted #9CA3AF titles and crisp #FFFFFF links + bottom utility row.`,

  amazon: `
BRAND CLONE SIGNATURE — AMAZON (OVERRIDES ALL GENERIC STYLE PALETTES):
- Header Top Bar: background:#131921 (Amazon Dark Navy) with white logo + "Deliver to" + centered white search bar ending in #FEBD69 amber search button + Account & Lists + Returns & Orders + #FF9900 Cart badge.
- Secondary Sub-Nav Bar: background:#232F3E (slate-navy), compact 40px row with "All", "Today's Deals", "Fresh", "Electronics", "Prime", "Customer Service".
- Canvas: #E3E6E6 light neutral grey. Wide promotional hero banner + overlapping 4-column white bento/category grid cards (#FFFFFF, padding:20px, dark #0F1111 headings, #007185 teal "See more" links, real product <img> thumbnails) + horizontal scrollable deal shelf + #232F3E & #131921 stacked footer.`,

  ecommerce: `
DOMAIN PALETTE & DENSITY — E-COMMERCE MARKETPLACE (OVERRIDES SAAS DEFAULTS):
- Page canvas: #F1F5F9 or #F5F5F5, crisp #FFFFFF product shelves and cards with 1px solid #E5E7EB borders.
- Header: compact 64px top bar (padding:12px 32px) with brand logo, prominent centered search input bar, account, and cart button.
- Category strip + compact wide sale banner (240-300px tall) + multiple 4-5 column product grids with <img> photos, product titles, prices, discounts, and star ratings + 4-5 column dense footer.
- Tight marketplace vertical rhythm (16-24px section padding, NOT 80-120px SaaS whitespace). ALWAYS dark text (#0F172A) on white/light/pastel cards.`,

  brandClone: `
BRAND CLONE OVERRIDE (CRITICAL):
- The user requested a clone/adaptation of a SPECIFIC named brand or product site.
- DO NOT use the default #4F46E5/#7C3AED purple SaaS palette or Apple/Linear marketing templates unless that brand itself uses them.
- Use that brand's authentic signature colors, header navigation layout, card density, content types, currency/labels, and footer structure cleanly.`,
};

function detectBrandOrDomain(prompt: string): { brandKey: string; isEcommerce: boolean; isClone: boolean } {
  const p = prompt.toLowerCase();
  if (p.includes('flipkart')) return { brandKey: 'flipkart', isEcommerce: true, isClone: true };
  if (p.includes('amazon')) return { brandKey: 'amazon', isEcommerce: true, isClone: true };
  const isEcommerce = /\b(ecommerce|e-commerce|marketplace|store|storefront|shop|shopping|cart|checkout|catalog|deals|myntra|meesho|ajio|nykaa|shopify|product grid)\b/i.test(p);
  const isClone = /\b(clone|replica|like\s+[a-z0-9]+|redesign)\b/i.test(p) ||
    /\b(netflix|spotify|youtube|airbnb|uber|zomato|swiggy|instagram|twitter|linkedin|notion|github|stripe|linear|apple|nike|zara|myntra|meesho|nykaa)\b/i.test(p);
  return { brandKey: isClone && isEcommerce ? 'ecommerce' : isClone ? 'brandClone' : isEcommerce ? 'ecommerce' : '', isEcommerce, isClone };
}

function detectThemeFromPrompt(prompt: string): string {
  const p = prompt.toLowerCase();
  const domain = detectBrandOrDomain(prompt);
  if (domain.brandKey) return domain.brandKey;
  if (p.includes('fashion') || p.includes('luxury') || p.includes('apparel') || p.includes('clothing') || p.includes('editorial') || p.includes('atelier') || p.includes('jewelry') || p.includes('boutique') || p.includes('lifestyle')) return 'luxury';
  if (p.includes('dark') || p.includes('dark mode') || p.includes('dark theme') || p.includes('dark enterprise')) return 'dark';
  if (p.includes('vibrant') || p.includes('playful') || p.includes('colorful')) return 'vibrant';
  if (p.includes('corporate') || p.includes('enterprise') || p.includes('professional')) return 'corporate';
  if (p.includes('light mode') || p.includes('light theme') || p.includes('clean') || p.includes('minimal')) return 'light';
  return '';
}

const LOW_FIDELITY_PALETTE = `
LOW-FIDELITY WIREFRAME MODE (CRITICAL — OVERRIDES HIGH-FIDELITY STYLING):
You are generating a CLEAN LOW-FIDELITY STRUCTURAL WIREFRAME (lo-fi blueprint), NOT a colorful finished visual design.
STRICT LOW-FIDELITY RULES:
- Background canvas: #FFFFFF. Alternate section surfaces: #FFFFFF and #F8FAFC only.
- Card / panel surfaces: #FFFFFF or #F1F5F9 with crisp 1px solid #CBD5E1 border.
- Text primary: #0F172A. Secondary text: #475569. Muted placeholder labels: #94A3B8.
- Primary CTA / active highlight: flat #1E293B (slate-800) or #0D9488 outline/flat fill with white text — NO gradients anywhere!
- NO box-shadow, NO backdrop-filter, NO glowing effects, NO radial gradients.
- NO <img> photo tags or Unsplash URLs! For media/chart/image slots, draw clean wireframe placeholder boxes (background:#E2E8F0; border:1px dashed #94A3B8; border-radius:6px) containing a simple centered monochrome SVG icon (image/chart/avatar outline) or simple placeholder bars.
- Tighter structural padding (28-44px vertical section padding, 14-16px card padding, clean 8-16px gaps).
- Prioritize clear layout skeleton, alignment, typography scale, and real structural labels over decorative polish.`;

function getThemePalette(style: string, prompt = '', fidelity = 'high'): string {
  if (fidelity === 'low') return LOW_FIDELITY_PALETTE;
  const detected = detectThemeFromPrompt(prompt);
  if (detected && BRAND_PALETTES[detected]) return BRAND_PALETTES[detected];
  if (detected && THEME_PALETTES[detected]) return THEME_PALETTES[detected];
  if (style === 'dashboard' || style === 'enterprise') return THEME_PALETTES.dark;
  if (style === 'playful' || style === 'startup') return THEME_PALETTES.vibrant;
  if (style === 'saas' || style === 'corporate') return THEME_PALETTES.corporate;
  return THEME_PALETTES.light;
}

const VARIANT_DIRECTIVES: Record<string, string> = {
  A: `LAYOUT ARCHITECTURE VARIANT A ("Sidebar + Cards / Classic Structure"):
- If dashboard/app: Use a classic left vertical Sidebar Navigation (240px) + top bar + KPI summary row + main visual/chart + table/feed below.
- If marketing/landing/onboarding: Use a clean classic top navbar + split hero + structured 3-column feature cards + vertical section cadence.
- Prioritize scannability and familiar left-to-right navigation.`,
  B: `LAYOUT ARCHITECTURE VARIANT B ("Top Nav + Wide Spotlight / Focal-First"):
- Do NOT use a left sidebar. Use a sleek horizontal top navigation bar (64px) across the full width.
- Put the primary centerpiece (wide analytics chart, large hero showcase, or primary interactive step) prominently near the top, with compact KPI or supporting cards arranged cleanly below/beside it.`,
  C: `LAYOUT ARCHITECTURE VARIANT C ("Split View / Side-by-Side Modular"):
- Use a compact slim header and an asymmetric 2-column Split View body layout (e.g. 55% / 45% or 60% / 40% side-by-side panels) so the primary visual/chart/form sits directly alongside the secondary table/list/details panel.`,
};

export function buildSystemPrompt(
  style: string,
  prompt = '',
  fidelity = 'high',
  mode: 'generate' | 'chat' | 'mix' = 'generate',
  memoryRules?: MemoryRule[]
): string {
  const base = fidelity === 'low'
    ? SYSTEM_PROMPT_BASE.replace(
        'worthy of Awwwards, Godly.website, and Land-book.',
        'structured as a crisp, clean, editable low-fidelity wireframe blueprint.'
      )
    : SYSTEM_PROMPT_BASE;

  const parts = [base, getThemePalette(style, prompt, fidelity)];

  if (memoryRules && memoryRules.length > 0) {
    const rulesList = memoryRules.map(r => `- ${r.label}: ${r.value}`).join('\n');
    parts.push(`USER PERSISTENT RULES ("What I remember" — ALWAYS obey these in every response):\n${rulesList}`);
  }

  if (mode === 'chat' || mode === 'mix') {
    parts.push(`CONVERSATIONAL EDIT OUTPUT FORMAT:
- On the VERY FIRST LINE before the root <div>, optionally include a single HTML comment:
  <!-- WF_META:{"summary":"One crisp sentence describing the exact change made","comparison":false,"layoutTitle":"Short screen title"} -->
- Set "comparison":true ONLY when the user explicitly asks to add a side-by-side variant/dark-mode copy next to the original (in that case, render a horizontal flex container holding both the original <div> and the new variant <div> side-by-side with gap:48px).
- Immediately follow with ONLY the single root <div> HTML (no markdown fences, no prose outside the comment).
- Preserve all untouched sections, layout proportions, and existing copy unless the user asked to change them.`);
  }

  return parts.join('\n\n');
}

export function buildAgentPrompt(
  prompt: string,
  device: string,
  style: string,
  fidelity = 'high',
  layoutVariant?: string
): string {
  const w = DEVICE_WIDTHS[device] || 1440;
  const domain = detectBrandOrDomain(prompt);

  const sectionHits = (prompt.toLowerCase().match(/\b(hero|header|nav|footer|pricing|faq|testimonial|feature|benefit|how it works|integration|showcase|cta|social proof|stats|metric|logo|newsletter|about|team|contact|gallery|portfolio|blog|comparison|announcement|banner|dashboard|sidebar|kpi|chart|table|onboarding|signup|login|category|deals|product|cart|carousel)\b/g) || []).length;

  const estimatedSections = domain.isEcommerce
    ? Math.max(sectionHits, fidelity === 'low' ? 5 : 7)
    : Math.max(sectionHits, fidelity === 'low' ? 4 : 6);
  const variantHint = layoutVariant && VARIANT_DIRECTIVES[layoutVariant]
    ? `\n${VARIANT_DIRECTIVES[layoutVariant]}\n`
    : '';

  const styleDirective = domain.brandKey
    ? 'Use the AUTHENTIC BRAND / DOMAIN SIGNATURE PALETTE & LAYOUT DENSITY from the system prompt (overriding generic SaaS styles)'
    : `Use the ${style} color palette from the system prompt`;
  const spacingDirective = domain.isEcommerce
    ? 'compact marketplace rhythm (14-24px section padding, crisp bordered product cards)'
    : 'generous 64-96px section padding and layered card shadows';

  const fidelityRequirements = fidelity === 'low'
    ? `- LOW-FIDELITY WIREFRAME STYLE: Monochrome/slate grayscale palette ONLY, 1px solid #CBD5E1 borders, NO gradients, NO drop-shadows, NO Unsplash photos (use clean wireframe placeholder frames with subtle SVG icons), compact 28-44px vertical section padding.`
    : `- HIGH-FIDELITY POLISHED STYLE: ${styleDirective}, crisp SVG icons, ${spacingDirective}, and AI-generated visuals via <img src="wf-ai://{slug}" alt="{detailed visual description}" style="width:Xpx;height:Ypx;..."> where imagery belongs.`;

  return `${prompt.trim()}
${variantHint}
TECHNICAL REQUIREMENTS:
- Root div: style="width:${w}px;display:flex;flex-direction:column"
${fidelityRequirements}
- Use explicit px widths for columns/cards/images (width:100% only on top-level full-width section wrappers)
- NEVER set overflow:hidden on text containers; ensure strong readable contrast on every surface
- Output ALL ${estimatedSections}+ logical sections with data-section attributes from top header down to footer — do NOT truncate
- Write REAL copy specific to this product/brand. No lorem ipsum, no placeholder text.`;
}

export function buildChatUserPrompt(
  instruction: string,
  currentHtml: string,
  device: string,
  style: string,
  fidelity = 'high',
  chatHistory?: ChatTurn[],
  secondaryHtml?: string,
  mode: 'chat' | 'mix' = 'chat'
): string {
  const w = DEVICE_WIDTHS[device] || 1440;
  const historyStr = (chatHistory || [])
    .slice(-6)
    .map(t => `${t.role === 'user' ? 'User' : 'Assistant'}: ${t.text}`)
    .join('\n');

  if (mode === 'mix' && secondaryHtml) {
    return `TASK: Combine/mix two wireframe layouts according to the user's instruction.

USER MIX INSTRUCTION:
${instruction.trim()}

TARGET WIDTH: ${w}px | STYLE: ${style} | FIDELITY: ${fidelity}

LAYOUT A HTML (base layout):
${currentHtml}

LAYOUT B HTML (source elements/charts to merge):
${secondaryHtml}

Return <!-- WF_META:{...} --> followed immediately by the single merged root <div>.`;
  }

  const mobileAdaptHint = w <= 480
    ? `\nMOBILE CONVERSION REQUIREMENTS:\n- Convert the root container to width:390px;display:flex;flex-direction:column.\n- Stack multi-column horizontal rows/grids vertically (flex-direction:column) so cards never overflow horizontally.\n- Clamp all child card/image widths to <= 358px (no 560px/1200px desktop widths remaining).\n- Use compact mobile padding (20px 16px on sections, 14px on cards) and mobile type scale (28-34px hero, 22-26px headings, 14-15px body).`
    : '';

  return `TASK: Modify the existing wireframe HTML below according to the user's request.

RECENT CONVERSATION:
${historyStr || '(initial edit)'}

USER REQUEST:
${instruction.trim()}

TARGET WIDTH: ${w}px | STYLE: ${style} | FIDELITY: ${fidelity}${mobileAdaptHint}

CURRENT WIREFRAME HTML:
${currentHtml}

Return <!-- WF_META:{"summary":"...","comparison":false,"layoutTitle":"..."} --> followed immediately by the single updated root <div>.`;
}

// ─── Telemetry SSE Passthrough ────────────────────────────────────────────────
//
// Wraps the raw IncomingMessage in a Transform stream that:
//   1. Passes every byte through unchanged (stream behaviour is identical)
//   2. Inspects SSE data lines for finish_reason and usage metadata
//   3. Resolves telemetryPromise when the stream ends

function wrapWithTelemetry(
  source: http.IncomingMessage,
  startTime: number,
  model: string,
  complexityScore: number,
  tokenBudget: number,
  cancelStream?: () => void
): OpenRouterStreamResult {
  let promptTokens     = 0;
  let completionTokens = 0;
  let reasoningTokens  = 0;
  let totalTokens      = 0;
  let finishReason: StreamTelemetry['finishReason'] = 'unknown';
  let resolveTelemetry!: (t: StreamTelemetry) => void;

  const telemetryPromise = new Promise<StreamTelemetry>((resolve) => {
    resolveTelemetry = resolve;
  });

  let lineBuffer = '';

  const transform = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      lineBuffer += chunk.toString('utf8');

      // Process complete lines from the buffer
      let nlIdx: number;
      while ((nlIdx = lineBuffer.indexOf('\n')) !== -1) {
        const line = lineBuffer.slice(0, nlIdx).trim();
        lineBuffer  = lineBuffer.slice(nlIdx + 1);

        if (line.startsWith('data: ') && line !== 'data: [DONE]') {
          try {
            const json = JSON.parse(line.slice(6));

            // Capture finish_reason (may appear before usage in some models)
            const choice = json.choices?.[0];
            if (choice?.finish_reason && choice.finish_reason !== null) {
              finishReason = choice.finish_reason as StreamTelemetry['finishReason'];
            }

            // Capture token usage (usually in the last non-[DONE] chunk)
            if (json.usage) {
              promptTokens     = json.usage.prompt_tokens     ?? promptTokens;
              completionTokens = json.usage.completion_tokens ?? completionTokens;
              reasoningTokens  = json.usage.reasoning_tokens  ?? reasoningTokens;
              totalTokens      = json.usage.total_tokens       ?? totalTokens;
            }
          } catch { /* ignore SSE parse errors — data passes through unchanged */ }
        }
      }

      this.push(chunk);
      callback();
    },

    flush(callback) {
      const durationMs = Date.now() - startTime;
      resolveTelemetry({
        promptTokens,
        completionTokens,
        reasoningTokens,
        // Fix H-04: if OpenRouter omits the usage chunk, all token counters stay 0.
        // Fall back to tokenBudget as a conservative ceiling so daily quota is always consumed.
        totalTokens:   totalTokens || (promptTokens + completionTokens) || tokenBudget,
        finishReason,
        durationMs,
        model,
        complexityScore,
        tokenBudget,
      });
      callback();
    },
  });

  // Pipe source into transform; propagate source errors
  source.pipe(transform);
  source.on('error', (err) => transform.destroy(err));

  return { stream: transform, telemetryPromise, model, complexityScore, tokenBudget, cancelStream };
}

// ─── callOpenRouterStream ─────────────────────────────────────────────────────
//
// Main entry point for generation.
//
// Integrates all 4 pillars:
//   Pillar 1 — Wraps stream in telemetry passthrough (wrapWithTelemetry)
//   Pillar 2 — Uses dynamic token budget from scoreComplexity
//   Pillar 4 — Routes model via resolveModel based on complexity + plan
//
// @param opts - Generation options (prompt, device, style, model, etc.)
// @param plan - User's plan for model routing ('free' | 'pro')

export function callOpenRouterStream(
  opts: GenerateOptions,
  plan = 'free'
): Promise<OpenRouterStreamResult> {
  return new Promise((resolve, reject) => {
    const apiKey = process.env.OPENROUTER_API_KEY?.trim();
    if (!apiKey) {
      return reject(new Error('OPENROUTER_API_KEY is not configured on the server.'));
    }

    // ── Pillar 2: Dynamic Token Budget ───────────────────────────────────────
    // Use pre-computed complexity if budget middleware already scored (avoids re-scoring)
    const fidelity    = opts.fidelity ?? 'high';
    const mode        = opts.mode ?? 'generate';
    const complexity  = opts._complexity ?? scoreComplexity(opts.prompt, opts.device, fidelity, mode);
    const tokenBudget = opts.maxTokens
      ? Math.min(opts.maxTokens, complexity.tokenBudget)
      : complexity.tokenBudget;

    // ── Pillar 4: Model Routing ───────────────────────────────────────────────
    // Fix C-03: was hardcoded 'kimi-2-6'; now uses DEFAULT_MODEL_KEY from constants.ts
    const modelKey   = opts.model ?? DEFAULT_MODEL_KEY;
    const rawModel   = MODEL_MAP[modelKey] ?? (modelKey.includes('/') ? modelKey : DEFAULT_MODEL);
    const modelName  = resolveModel(rawModel, complexity.score, plan);

    // ── Prompt Construction ───────────────────────────────────────────────────
    const systemPrompt = buildSystemPrompt(opts.style, opts.prompt, fidelity, mode, opts.memoryRules);
    const userPrompt   = (mode === 'chat' || mode === 'mix') && opts.currentHtml
      ? buildChatUserPrompt(
          opts.prompt,
          opts.currentHtml,
          opts.device,
          opts.style,
          fidelity,
          opts.chatHistory,
          opts.secondaryHtml,
          mode
        )
      : buildAgentPrompt(opts.prompt, opts.device, opts.style, fidelity, opts.layoutVariant);

    const payload = JSON.stringify({
      model:       modelName,
      max_tokens:  tokenBudget,
      temperature: opts.temperature ?? 0.3,
      stream:      true,
      // Ask OpenRouter to include usage metadata in stream chunks (Pillar 1)
      stream_options: { include_usage: true },
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user',   content: userPrompt },
      ],
    });

    const startTime = Date.now();

    const reqOptions: https.RequestOptions = {
      hostname: 'openrouter.ai',
      port:     443,
      path:     '/api/v1/chat/completions',
      method:   'POST',
      timeout:  120_000,
      headers: {
        'Authorization':  `Bearer ${apiKey}`,
        'HTTP-Referer':   'https://wireframe-ai.figma.plugin',
        'X-Title':        'Wireframer AI',
        'Content-Type':   'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    };

    const req = https.request(reqOptions, (res: http.IncomingMessage) => {
      if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8').slice(0, 300);
          reject(new Error(`OpenRouter error ${res.statusCode}: ${body}`));
        });
        return;
      }

      // ── Pillar 1: Wrap stream with telemetry passthrough & cancelStream ─────
      const cancelStream = () => {
        try {
          req.destroy();
          res.destroy();
        } catch { /* ignore */ }
      };

      const result = wrapWithTelemetry(res, startTime, modelName, complexity.score, tokenBudget, cancelStream);
      resolve(result);
    });

    // Fix AI-H-02: Timeout handler
    req.on('timeout', () => {
      req.destroy(new Error('OpenRouter request timed out after 120s'));
    });

    req.on('error', (err: Error) => {
      reject(new Error(`OpenRouter network error: ${err.message}`));
    });

    req.write(payload);
    req.end();
  });
}

// ─── AI Image Generation (OpenRouter Images API + Gemini Fallback + Cache) ───

export interface GeneratedAiImageResult {
  base64:      string;
  contentType: string;
  dataUrl:     string;
  model:       string;
  aspectRatio: string;
  cached:      boolean;
}

const IMAGE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const IMAGE_CACHE_MAX    = 160;
const _aiImageCache = new Map<string, { base64: string; contentType: string; dataUrl: string; model: string; ts: number }>();

const SUPPORTED_ASPECT_RATIOS: Array<{ label: string; ratio: number }> = [
  { label: '21:9', ratio: 21 / 9 },
  { label: '16:9', ratio: 16 / 9 },
  { label: '3:2',  ratio: 3 / 2 },
  { label: '4:3',  ratio: 4 / 3 },
  { label: '1:1',  ratio: 1 },
  { label: '3:4',  ratio: 3 / 4 },
  { label: '2:3',  ratio: 2 / 3 },
  { label: '9:16', ratio: 9 / 16 },
];

export function pickClosestAspectRatio(width?: number, height?: number): string {
  if (!width || !height || width <= 0 || height <= 0) return '4:3';
  const target = width / height;
  let best = SUPPORTED_ASPECT_RATIOS[3];
  let bestDiff = Math.abs(target - best.ratio);
  for (const cand of SUPPORTED_ASPECT_RATIOS) {
    const diff = Math.abs(target - cand.ratio);
    if (diff < bestDiff) {
      best = cand;
      bestDiff = diff;
    }
  }
  return best.label;
}

function setCachedImage(key: string, entry: { base64: string; contentType: string; dataUrl: string; model: string }): void {
  if (_aiImageCache.size >= IMAGE_CACHE_MAX) {
    const oldestKey = _aiImageCache.keys().next().value;
    if (oldestKey) _aiImageCache.delete(oldestKey);
  }
  _aiImageCache.set(key, { ...entry, ts: Date.now() });
}

function openRouterJsonPost(path: string, payloadObj: unknown, apiKey: string, timeoutMs = 24_000): Promise<any> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payloadObj);
    const req = https.request(
      {
        hostname: 'openrouter.ai',
        port:     443,
        path,
        method:   'POST',
        timeout:  timeoutMs,
        headers: {
          'Authorization':  `Bearer ${apiKey}`,
          'HTTP-Referer':   'https://wireframe-ai.figma.plugin',
          'X-Title':        'Wireframer AI',
          'Content-Type':   'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
      },
      (res: http.IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error(`OpenRouter image API error ${res.statusCode}: ${raw.slice(0, 240)}`));
          }
          try {
            resolve(JSON.parse(raw));
          } catch {
            reject(new Error(`Invalid JSON from OpenRouter image API: ${raw.slice(0, 160)}`));
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error(`OpenRouter image request timed out after ${Math.round(timeoutMs / 1000)}s`)));
    req.on('error', (err: Error) => reject(new Error(`OpenRouter image network error: ${err.message}`)));
    req.write(body);
    req.end();
  });
}

function downloadRemoteImageAsBase64(imageUrl: string, timeoutMs = 12_000): Promise<{ base64: string; contentType: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(imageUrl);
    const client = parsed.protocol === 'http:' ? http : https;
    const req = client.get(
      imageUrl,
      { timeout: timeoutMs },
      (res: http.IncomingMessage) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          downloadRemoteImageAsBase64(res.headers.location, timeoutMs).then(resolve).catch(reject);
          return;
        }
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          return reject(new Error(`Remote image HTTP ${res.statusCode}`));
        }
        const contentType = String(res.headers['content-type'] || 'image/png').split(';')[0].trim();
        if (!contentType.startsWith('image/')) {
          res.resume();
          return reject(new Error(`Remote URL did not return image content-type (${contentType})`));
        }
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          if (buf.length < 64) return reject(new Error('Downloaded image buffer empty'));
          resolve({ base64: buf.toString('base64'), contentType });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('Remote image download timed out')));
    req.on('error', (err: Error) => reject(err));
  });
}

function detectImageMimeFromBase64(b64: string): string {
  if (b64.startsWith('/9j/')) return 'image/jpeg';
  if (b64.startsWith('iVBOR')) return 'image/png';
  if (b64.startsWith('R0lGOD')) return 'image/gif';
  if (b64.startsWith('UklGR')) return 'image/webp';
  return 'image/png';
}

const COMPACT_SIZE_BY_RATIO: Record<string, string> = {
  '21:9': '672x288',
  '16:9': '640x360',
  '3:2':  '576x384',
  '4:3':  '512x384',
  '1:1':  '512x512',
  '3:4':  '384x512',
  '2:3':  '384x576',
  '9:16': '360x640',
};

function computeCompactImageSize(aspectRatio: string): string {
  return COMPACT_SIZE_BY_RATIO[aspectRatio] || '512x384';
}

async function normalizeImagePayload(rawUrlOrB64: string): Promise<{ base64: string; contentType: string; dataUrl: string }> {
  const dataMatch = rawUrlOrB64.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/);
  if (dataMatch) {
    const contentType = dataMatch[1];
    const base64 = dataMatch[2].replace(/\s+/g, '');
    return { base64, contentType, dataUrl: `data:${contentType};base64,${base64}` };
  }
  if (/^https?:\/\//i.test(rawUrlOrB64)) {
    const { base64, contentType } = await downloadRemoteImageAsBase64(rawUrlOrB64);
    return { base64, contentType, dataUrl: `data:${contentType};base64,${base64}` };
  }
  const cleanB64 = rawUrlOrB64.replace(/\s+/g, '');
  if (cleanB64.length < 64) throw new Error('Image payload too small');
  const contentType = detectImageMimeFromBase64(cleanB64);
  return { base64: cleanB64, contentType, dataUrl: `data:${contentType};base64,${cleanB64}` };
}

export async function generateAiImage(opts: {
  prompt: string;
  width?: number;
  height?: number;
  context?: string;
}): Promise<GeneratedAiImageResult> {
  const apiKey = process.env.OPENROUTER_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('OPENROUTER_API_KEY is not configured on the server.');
  }

  const rawPrompt = String(opts.prompt || '').trim().slice(0, 320);
  if (!rawPrompt) {
    throw new Error('Image prompt is required.');
  }
  const contextSnippet = String(opts.context || '').trim().slice(0, 100);
  const aspectRatio = pickClosestAspectRatio(opts.width, opts.height);

  const normalizedKey = `${rawPrompt.toLowerCase()}::${contextSnippet.toLowerCase()}::${aspectRatio}`;
  const cached = _aiImageCache.get(normalizedKey);
  if (cached && Date.now() - cached.ts < IMAGE_CACHE_TTL_MS) {
    return { ...cached, aspectRatio, cached: true };
  }

  const visualPrompt = [
    rawPrompt,
    contextSnippet ? `Theme/brand visual style context: ${contextSnippet}` : '',
    'High-resolution clean commercial UI/product photography, crisp studio lighting, natural framing, no distorted watermarks or gibberish text.',
  ].filter(Boolean).join('. ');

  const primaryModel = process.env.OPENROUTER_IMAGE_MODEL?.trim() || 'black-forest-labs/flux.2-klein-4b';
  const fallbackModel = process.env.OPENROUTER_IMAGE_FALLBACK_MODEL?.trim() || 'google/gemini-2.5-flash-image';

  // Strategy 1: OpenRouter unified Images API (FLUX.2 Klein / Seedream / etc.)
  const compactSize = computeCompactImageSize(aspectRatio);
  try {
    const resJson = await openRouterJsonPost(
      '/api/v1/images',
      {
        model:        primaryModel,
        prompt:       visualPrompt,
        aspect_ratio: aspectRatio,
        ...(compactSize ? { size: compactSize } : {}),
      },
      apiKey,
      24_000
    );
    const first = Array.isArray(resJson?.data) ? resJson.data[0] : null;
    const candidate = first?.url || first?.b64_json;
    if (typeof candidate === 'string' && candidate.trim()) {
      const normalized = await normalizeImagePayload(candidate.trim());
      setCachedImage(normalizedKey, { ...normalized, model: primaryModel });
      return { ...normalized, model: primaryModel, aspectRatio, cached: false };
    }
  } catch {
    // Fall through cleanly to Gemini multimodal chat/completions fallback
  }

  // Strategy 2: OpenRouter Chat Completions multimodal fallback (Gemini Flash Image)
  const chatRes = await openRouterJsonPost(
    '/api/v1/chat/completions',
    {
      model:      fallbackModel,
      modalities: ['image', 'text'],
      max_tokens: 1024,
      messages: [
        {
          role:    'user',
          content: `Generate a clean high-resolution ${aspectRatio} visual image for: ${visualPrompt}`,
        },
      ],
    },
    apiKey,
    26_000
  );

  const msg = chatRes?.choices?.[0]?.message;
  const imgEntry = Array.isArray(msg?.images) ? msg.images[0] : null;
  const rawImage =
    imgEntry?.image_url?.url ||
    imgEntry?.url ||
    (typeof msg?.content === 'string'
      ? msg.content.match(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/)?.[0] ||
        msg.content.match(/https?:\/\/[^\s)"']+\.(?:png|jpg|jpeg|webp)/i)?.[0]
      : null);

  if (!rawImage || typeof rawImage !== 'string') {
    throw new Error('No image payload returned from AI image model.');
  }

  const normalized = await normalizeImagePayload(rawImage.trim());
  setCachedImage(normalizedKey, { ...normalized, model: fallbackModel });
  return { ...normalized, model: fallbackModel, aspectRatio, cached: false };
}
