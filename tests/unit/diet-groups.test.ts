import { describe, expect, it } from "vitest";
import { enforceDietGroup } from "@/lib/pricing/diet-groups";

/**
 * From a Walmart capture on 2026-12-06: the model put two gluten-free loaves
 * beside wheat bread, which would offer wheat as the cheaper swap.
 */
describe("enforceDietGroup", () => {
  it("moves a gluten-free loaf out of the ordinary bread group", () => {
    expect(enforceDietGroup("Promise Gluten Free Brioche Loaf", "brioche-bread")).toBe(
      "gluten-free-brioche-bread",
    );
    expect(
      enforceDietGroup("Promise Gluten Free Handcrafted Sourdough Rustic White Loaf", "sourdough-bread"),
    ).toBe("gluten-free-sourdough-bread");
  });

  it("leaves a correct gluten-free group alone", () => {
    expect(enforceDietGroup("Promise Gluten Free Soft White Bread Loaf", "gluten-free-bread")).toBe(
      "gluten-free-bread",
    );
    expect(enforceDietGroup("Catelli Gluten-Free Spaghetti", "gluten-free-spaghetti")).toBe(
      "gluten-free-spaghetti",
    );
  });

  it("takes an ordinary product out of a free-from group", () => {
    expect(enforceDietGroup("Wonder White Sliced Bread", "gluten-free-bread")).toBe("bread");
    expect(enforceDietGroup("Central Dairies 2% Milk", "lactose-free-2-percent-milk")).toBe(
      "2-percent-milk",
    );
  });

  it("separates lactose-free dairy milk", () => {
    expect(enforceDietGroup("Natrel Lactose Free Chocolate Milk", "chocolate-milk")).toBe(
      "lactose-free-chocolate-milk",
    );
  });

  it("ignores the label where the ordinary product has none of it anyway", () => {
    // Real catalogue rows in December 2026 that say gluten/lactose free.
    expect(enforceDietGroup("Pepperoni Gluten Free Snack Sticks", "pepperoni-snack-stick")).toBe(
      "pepperoni-snack-stick",
    );
    expect(enforceDietGroup("Black Diamond Lactose Free Cheddar", "block-cheddar-cheese")).toBe(
      "block-cheddar-cheese",
    );
    expect(enforceDietGroup("Lactose Free Salted Butter", "salted-butter")).toBe("salted-butter");
  });

  it("never applies lactose-free to plant milks", () => {
    expect(enforceDietGroup("Oatly Chocolate Oat Milk, lactose free", "chocolate-oat-milk")).toBe(
      "chocolate-oat-milk",
    );
    expect(enforceDietGroup("Silk Unsweetened Soy, lactose free", "unsweetened-soy-milk")).toBe(
      "unsweetened-soy-milk",
    );
  });
});
