/**
 * Keeps "free-from" products out of their ordinary product's group, and the
 * other way round.
 *
 * A group is what the app offers as cheaper alternatives. Putting a gluten-free
 * loaf in `sourdough-bread` tells someone avoiding gluten that a wheat loaf is
 * the cheaper swap. The model did exactly that for a Walmart capture on
 * 2026-12-06: Promise Gluten Free Brioche went to `brioche-bread` and Promise
 * Gluten Free Sourdough to `sourdough-bread`, while other Promise loaves in the
 * same batch went to `gluten-free-bread`.
 *
 * Scoped to products whose ordinary version contains the thing. "Gluten free"
 * printed on pepperoni or cheddar, or "lactose free" on oat milk, changes
 * nothing a shopper would swap on. In December 2026 the catalogue had 30 such
 * products; splitting them out would only have broken their comparisons.
 */

type Rule = {
  slug: string;
  /** The name says it. */
  said: RegExp;
  /** The group's last words name a product that normally contains it. */
  scope: RegExp;
  /** Never applies, e.g. plant milks are lactose free by nature. */
  except?: RegExp;
};

const RULES: Rule[] = [
  {
    slug: "gluten-free",
    said: /\bgluten[\s-]?free\b|\bsans gluten\b/i,
    scope:
      /(bread|loaf|bagel|bun|roll|pita|naan|tortilla|wrap|baguette|brioche|muffin|crust|pizza|pasta|spaghetti|penne|macaroni|fusilli|rotini|linguine|lasagna|noodle|cracker|cookie|cereal|flour|waffle|pancake|cake)s?$/,
  },
  {
    slug: "lactose-free",
    said: /\blactose[\s-]?free\b|\bsans lactose\b/i,
    scope: /(milk|cream|yogurt|yoghurt|kefir|ice-cream|sour-cream|cottage-cheese)$/,
    except: /\b(oat|almond|soy|coconut|rice|cashew|pea|plant|hemp)\b/i,
  },
];

/**
 * The group a product belongs in, given the group the model chose.
 *
 * `text` is the product's brand and name. Returns `group` unchanged unless a
 * rule applies.
 */
export function enforceDietGroup(text: string, group: string): string {
  let out = group;
  for (const r of RULES) {
    const prefix = `${r.slug}-`;
    const base = out.startsWith(prefix) ? out.slice(prefix.length) : out;
    if (!r.scope.test(base)) continue;
    if (r.except && (r.except.test(text) || r.except.test(base.replace(/-/g, " ")))) continue;

    const says = r.said.test(text);
    if (says && !out.startsWith(prefix)) out = prefix + base;
    else if (!says && out.startsWith(prefix)) out = base;
  }
  return out;
}
