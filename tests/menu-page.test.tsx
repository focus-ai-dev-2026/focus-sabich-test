import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, test, vi } from "vitest";
import type { Dish } from "@/lib/menu";
import { MENU_FIXTURE } from "./menu-fixture";

// The menu that the mocked getMenu() returns. A test can swap it; afterEach puts the fixed menu back.
const menu = vi.hoisted(() => ({ items: undefined as Dish[] | undefined }));

// Keep everything in lib/menu.ts, but replace the Supabase read with the fixed menu.
// The check never touches Supabase or the network.
vi.mock("@/lib/menu", async (importOriginal) => {
  const { MENU_FIXTURE } = await import("./menu-fixture");
  return {
    ...(await importOriginal<typeof import("../lib/menu")>()),
    getMenu: async () => ({ items: menu.items ?? MENU_FIXTURE }),
  };
});

import MenuPage from "@/app/menu/page";

afterEach(() => {
  menu.items = undefined;
});

describe("app/menu/page.tsx", () => {
  test("the menu page shows the dishes", async () => {
    const html = renderToStaticMarkup(await MenuPage());
    const shown = MENU_FIXTURE.filter((dish) => html.includes(dish.name));

    if (shown.length === 0) {
      throw new Error("menu page shows no dishes");
    }
  });

  // Business rule: a dish that ran out (available = false) does not appear on the site.
  // "סביח בצלחת" is used because its name appears in no other dish's text.
  test("a sold-out dish does not appear on the menu", async () => {
    const soldOut = MENU_FIXTURE.find((dish) => dish.name === "סביח בצלחת");
    if (!soldOut) throw new Error('the fixed menu has no "סביח בצלחת" to mark as sold out');
    menu.items = MENU_FIXTURE.map((dish) => (dish.id === soldOut.id ? { ...dish, available: false } : dish));

    const html = renderToStaticMarkup(await MenuPage());

    if (html.includes(soldOut.name)) {
      throw new Error(`sold-out dish "${soldOut.name}" appears on the menu page`);
    }
  });

  // The price rule says every price is greater than 0, so this test fails on purpose.
  test("the first dish on the menu costs 0", () => {
    const first = MENU_FIXTURE[0];
    if (first.price !== 0) {
      throw new Error(`expected "${first.name}" to cost 0, but it costs ${first.price}`);
    }
  });
});
