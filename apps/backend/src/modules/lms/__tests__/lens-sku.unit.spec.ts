import {
  READERS_NEAR_PD_OFFSET_MM,
  axisDifference,
  axisTolerance,
  isPlanoLensSku,
  oneEyeRefusal,
  lensFieldsOf,
  lensPiecesRefusal,
  lensPowerForEye,
  lensSkuForEye,
  pdForEye,
  powerTolerance,
} from "../lens-sku";
import { SKU } from "../production";

const sku = (...a: Parameters<typeof lensSkuForEye>) => {
  const r = lensSkuForEye(...a);
  return r.ok ? r.sku : `FAULT: ${r.reason}`;
};

describe("lensSkuForEye (spec 2.1, 2.2)", () => {
  it.each([
    // index, sph, cyl, axis → SKU
    [1.56, -2.25, -0.5, 180, "LENS-SV-156-M225-M050"],
    [1.56, -2.25, 0, null, "LENS-SV-156-M225-M000"],
    [1.67, -6, -1.75, 10, "LENS-SV-167-M600-M175"],
    [1.56, 0, 0, null, "LENS-SV-156-P000-M000"],
    [1.56, 2.25, -0.25, 90, "LENS-SV-156-P225-M025"],
    // 0.25-step cylinder gets its own SKU, never rounded to 0.50.
    [1.56, -1, -0.75, 45, "LENS-SV-156-M100-M075"],
    // Plus cylinder is converted: sph + cyl, −cyl, axis ± 90.
    [1.56, -3, 1, 90, "LENS-SV-156-M200-M100"],
    [1.56, 1, 0.5, 30, "LENS-SV-156-P150-M050"],
    // -0.00 is 0.
    [1.56, -0, -0, null, "LENS-SV-156-P000-M000"],
    // Float noise from JSON is absorbed.
    [1.56, -2.2500000001, -0.4999999999, 180, "LENS-SV-156-M225-M050"],
    // From 10.00 D the token takes four digits.
    [1.56, -10, 0, null, "LENS-SV-156-M1000-M000"],
  ])("%p %p / %p x %p → %s", (ix, s, c, a, want) => {
    expect(sku(ix, "single_vision", s, c, a, null)).toBe(want);
  });

  it("every SKU it makes passes the production writer's SKU check", () => {
    for (const s of [-12, -8, -2.25, 0, 4, 11.5]) for (const c of [0, -0.25, -2]) {
      const r = lensSkuForEye(1.56, "single_vision", s, c, c ? 90 : null, null);
      expect(r.ok && SKU.test(r.sku)).toBe(true);
    }
  });

  it("refuses an off-grid sphere or cylinder instead of rounding it", () => {
    expect(sku(1.56, "single_vision", -2.1, 0, null, null)).toBe("FAULT: sphere is not in 0.25 steps");
    expect(sku(1.56, "single_vision", -2, -0.3, 90, null)).toBe("FAULT: cylinder is not in 0.25 steps");
  });

  it("needs an axis with a cylinder, and treats 0 as 180", () => {
    expect(sku(1.56, "single_vision", -2, -0.5, null, null)).toMatch(/axis/);
    expect(sku(1.56, "single_vision", -2, -0.5, 181, null)).toMatch(/axis/);
    expect(lensPowerForEye("single_vision", -2, -0.5, 0, null)).toEqual({
      ok: true,
      power: { sph: -2, cyl: -0.5, axis: 180 },
    });
  });

  it("wraps the axis at 90 and 180 when converting plus cylinder", () => {
    const axisAfter = (a: number) => {
      const r = lensPowerForEye("single_vision", 0, 0.5, a, null);
      return r.ok ? r.power.axis : null;
    };
    expect(axisAfter(90)).toBe(180);
    expect(axisAfter(180)).toBe(90);
    expect(axisAfter(0)).toBe(90);
    expect(axisAfter(1)).toBe(91);
    expect(axisAfter(91)).toBe(1);
  });

  it("refuses a missing or odd index", () => {
    expect(sku(null, "single_vision", -2, 0, null, null)).toMatch(/index/);
    expect(sku(156, "single_vision", -2, 0, null, null)).toMatch(/index/);
  });

  it("has no stock SKU for types that are not stock single-vision lenses", () => {
    expect(sku(1.56, "non_prescription", 0, 0, null, null)).toMatch(/plano/);
    expect(sku(1.56, "progressive_standard", -2, 0, null, 2)).toMatch(/no stock lens SKU for progressive standard/);
    expect(sku(1.56, "polarised_sport", -2, 0, null, null)).toMatch(/no stock lens SKU for polarised sport/);
  });
});

describe("readers (spec 2.2.4)", () => {
  it("adds each eye's ADD to the sphere, cylinder and axis unchanged", () => {
    expect(sku(1.56, "readers", 0, 0, null, 2)).toBe("LENS-SV-156-P200-M000");
    expect(sku(1.56, "readers", 0.25, -0.25, 180, 2)).toBe("LENS-SV-156-P225-M025");
    expect(lensPowerForEye("readers", 0.25, -0.25, 180, 2)).toEqual({
      ok: true,
      power: { sph: 2.25, cyl: -0.25, axis: 180 },
    });
  });

  it("gives the same lens whether ADD is added before or after the plus-cylinder conversion", () => {
    // +0.50 +1.00 x 90 with ADD +2.00 → sph 0.50 + 2.00 + 1.00 = +3.50, −1.00 x 180.
    expect(lensPowerForEye("readers", 0.5, 1, 90, 2)).toEqual({
      ok: true,
      power: { sph: 3.5, cyl: -1, axis: 180 },
    });
  });

  it("counts no ADD as 0", () => {
    expect(sku(1.56, "readers", 1.5, 0, null, null)).toBe("LENS-SV-156-P150-M000");
    expect(sku(1.56, "readers", 1.5, 0, null, undefined)).toBe("LENS-SV-156-P150-M000");
  });

  it("refuses an off-grid ADD for readers only", () => {
    expect(sku(1.56, "readers", 0, 0, null, 2.1)).toBe("FAULT: ADD is not in 0.25 steps");
    expect(sku(1.56, "readers", 1, 0, null, -1)).toBe("FAULT: ADD must be positive");
    // Single vision ignores ADD entirely, even a broken one.
    expect(sku(1.56, "single_vision", 0, 0, null, 2.1)).toBe("LENS-SV-156-P000-M000");
  });

  it("ignores ADD for every other type", () => {
    expect(lensPowerForEye("single_vision", -1, 0, null, 2)).toEqual({ ok: true, power: { sph: -1, cyl: 0, axis: null } });
    expect(lensPowerForEye("progressive_premium", -1, 0, null, 2)).toEqual({ ok: true, power: { sph: -1, cyl: 0, axis: null } });
  });
});

describe("pdForEye (spec 2.2)", () => {
  it("edges readers on the near PD, 1.5 mm less per eye, whatever the ADD", () => {
    expect(READERS_NEAR_PD_OFFSET_MM).toBe(1.5);
    expect(pdForEye("readers", 31)).toBe(29.5);
    expect(pdForEye("readers", 32.5)).toBe(31);
  });
  it("leaves every other type at the packet's PD", () => {
    expect(pdForEye("single_vision", 31.5)).toBe(31.5);
    expect(pdForEye("polarised_sport", 30)).toBe(30);
  });
  it("is null for a PD no eye could have", () => {
    expect(pdForEye("readers", 0)).toBeNull();
    expect(pdForEye("single_vision", 62)).toBeNull();
    expect(pdForEye("single_vision", 16.5)).toBeNull();
    expect(pdForEye("single_vision", 17)).toBe(17);
    expect(pdForEye("single_vision", 45)).toBe(45);
  });
  it("is null without a PD", () => {
    expect(pdForEye("readers", null)).toBeNull();
    expect(pdForEye("single_vision", undefined)).toBeNull();
  });
});

describe("lensFieldsOf (spec 6.3.1.1)", () => {
  const rx = {
    sph_right: 0,
    sph_left: 0.25,
    cyl_right: 0,
    cyl_left: -0.25,
    axis_right: null,
    axis_left: 180,
    add_right: 2,
    add_left: 2,
    pd_right: 31,
    pd_left: 31,
  };

  it("gives a readers packet's SKU, as-cut power and PD per eye, all with ADD and near PD", () => {
    expect(lensFieldsOf({ lens_type: "readers", lens_index: 1.56, prescription: rx })).toEqual({
      right: {
        sku: "LENS-SV-156-P200-M000",
        sku_problem: null,
        as_cut: { sph: 2, cyl: 0, axis: null },
        power_problem: null,
        edge_pd: 29.5,
        pd_problem: null,
      },
      left: {
        sku: "LENS-SV-156-P225-M025",
        sku_problem: null,
        as_cut: { sph: 2.25, cyl: -0.25, axis: 180 },
        power_problem: null,
        edge_pd: 29.5,
        pd_problem: null,
      },
    });
  });

  it("says why there is no PD to edge at", () => {
    const f = lensFieldsOf({ lens_type: "single_vision", lens_index: 1.56, prescription: { ...rx, pd_right: 62, pd_left: null } });
    expect(f?.right).toMatchObject({ edge_pd: null, pd_problem: "PD is outside 17 to 45 mm per eye" });
    expect(f?.left).toMatchObject({ edge_pd: null, pd_problem: "PD is missing" });
    // The lens itself is still worked out.
    expect(f?.right.sku).toBe("LENS-SV-156-P000-M000");
  });

  it("gives the reason, not a value, for a fault", () => {
    const f = lensFieldsOf({ lens_type: "single_vision", lens_index: 1.56, prescription: { ...rx, sph_right: -2.1 } });
    expect(f?.right).toMatchObject({ sku: null, as_cut: null });
    expect(f?.right.sku_problem).toMatch(/0.25 steps/);
    expect(f?.right.power_problem).toMatch(/0.25 steps/);
    expect(f?.left.sku).toBe("LENS-SV-156-P025-M025");
  });

  it("never puts a prescription value in a reason", () => {
    const f = lensFieldsOf({ lens_type: "readers", lens_index: 1.56, prescription: { ...rx, sph_right: -2.1, add_left: 2.1 } });
    expect(JSON.stringify([f?.right.sku_problem, f?.right.power_problem, f?.left.sku_problem]).replace(/0\.25 steps/g, "")).not.toMatch(/\d/);
  });

  it("is null for an unknown lens type", () => {
    expect(lensFieldsOf({ lens_type: "bifocal", lens_index: 1.56, prescription: rx })).toBeNull();
  });

  it("is null for a plano packet even if it carries a prescription", () => {
    expect(lensFieldsOf({ lens_type: "non_prescription", lens_index: 1.56, prescription: rx })).toBeNull();
  });

  it("is null for a plano packet", () => {
    expect(lensFieldsOf({ lens_type: "non_prescription", lens_index: null, prescription: null })).toBeNull();
  });
});

describe("lensmeter tolerances (spec 6.3.6.4)", () => {
  it.each([
    // sph, cyl → meridian, cylinder
    [-2, 0, 0.12, 0.09],
    [-2.25, -0.75, 0.12, 0.09], // highest meridian 3.00
    [-2.5, -0.75, 0.12, 0.12], // highest meridian 3.25
    [-4.75, -2.25, 0.12, 0.18], // ABDO worked example: highest −7.00, cyl 2.25
    [-6, -2, 0.12, 0.18],
    [-9.5, -0.5, 0.18, 0.12],
    [-14, -1, 0.25, 0.25],
    [-21, 0, 0.37, 0.25],
    [3, -0.5, 0.12, 0.09],
    [-1, -5, 0.12, 0.18], // highest meridian 6.00, cylinder above 4.00
  ])("%p / %p → ±%p meridian, ±%p cylinder", (s, c, m, cy) => {
    expect(powerTolerance({ sph: s, cyl: c, axis: c ? 90 : null })).toEqual({ meridian: m, cylinder: cy });
  });

  it.each([
    [0, null],
    [-0.12, null],
    [-0.25, 16],
    [-0.5, 9],
    [-0.75, 6],
    [-1, 4],
    [-1.5, 4],
    [-1.75, 3],
    [-2.5, 3],
    [-2.75, 2],
  ])("axis tolerance at cylinder %p is %p°", (c, want) => {
    expect(axisTolerance(c)).toBe(want);
  });

  it("treats 180 and 1 as neighbours", () => {
    expect(axisDifference(180, 1)).toBe(1);
    expect(axisDifference(178, 3)).toBe(5);
    expect(axisDifference(90, 95)).toBe(5);
    expect(axisDifference(10, 100)).toBe(90);
  });
});

describe("lensPiecesRefusal: the lenses scanned are this job's (spec 6.5.4)", () => {
  const packet = {
    lens_type: "single_vision",
    lens_index: 1.56,
    prescription: {
      sph_right: -2, cyl_right: -0.5, axis_right: 90, add_right: null, pd_right: 31,
      sph_left: -2.25, cyl_left: 0, axis_left: null, add_left: null, pd_left: 31,
    },
  };
  const R = { eye: "R" as const, sku: "LENS-SV-156-M200-M050" };
  const L = { eye: "L" as const, sku: "LENS-SV-156-M225-M000" };
  const both = ["R", "L"] as const;

  it("takes exactly the eyes to issue, each with its own lens", () => {
    expect(lensPiecesRefusal(packet, both, [R, L])).toBeNull();
    expect(lensPiecesRefusal(packet, ["L"], [L])).toBeNull();
    expect(lensPiecesRefusal(packet, both, [R])).toMatch(/each eye/);
    expect(lensPiecesRefusal(packet, ["L"], [R, L])).toMatch(/each eye/);
    expect(lensPiecesRefusal(packet, ["L"], [R])).toMatch(/each eye/);
  });

  it("refuses a wrong lens or a swapped pair without naming the right one", () => {
    const swapped = [{ eye: "R" as const, sku: L.sku }, { eye: "L" as const, sku: R.sku }];
    for (const wrong of [swapped, [R, { eye: "L" as const, sku: "LENS-SV-156-M250-M000" }]]) {
      const said = lensPiecesRefusal(packet, both, wrong)!;
      expect(said).toMatch(/not this job's lens/);
      expect(said).not.toMatch(/LENS-|M2/);
    }
  });

  it("refuses every lens for an eye with no stock SKU, and a packet that says nothing", () => {
    const off = { ...packet, prescription: { ...packet.prescription, sph_left: -2.1 } };
    expect(lensPiecesRefusal(off, both, [R, L])).toMatch(/no stock lens/);
    expect(lensPiecesRefusal(null, both, [R, L])).toMatch(/does not say/);
  });

  it("takes any lens without a power for a plano job, and none with one", () => {
    const plano = { lens_type: "non_prescription", lens_index: 1.56, prescription: null };
    const pair = (sku: string) => [{ eye: "R" as const, sku }, { eye: "L" as const, sku }];
    expect(lensPiecesRefusal(plano, both, pair("LENS-SV-156-P000-M000"))).toBeNull();
    expect(lensPiecesRefusal(plano, both, pair("LENS-PLANO-CLEAR"))).toBeNull();
    expect(lensPiecesRefusal(plano, both, pair(R.sku))).toBe("not this job's lens");
    for (const sku of ["LENS-SV-156-P000-M000", "LENS-SV-156-P000", "LENS-PL-150"]) expect([sku, isPlanoLensSku(sku)]).toEqual([sku, true]);
    // A power in any position, a frame, and nothing at all.
    for (const sku of ["LENS-SV-156-P000-M025", "LENS-SV-150-M200", "LENS-SV-167-M0100", "LENS-SV-156-P025-M000", "KLR-1", "PLANO", "LENS-"]) {
      expect([sku, isPlanoLensSku(sku)]).toEqual([sku, false]);
    }
  });

  it("replaces one eye alone only where that lens is kept in stock", () => {
    const rx = { sph_right: -2, cyl_right: 0, axis_right: null, add_right: 2, pd_right: 31, sph_left: -2, cyl_left: 0, axis_left: null, add_left: 2, pd_left: 31 };
    const packet = (lens_type: string) => ({ lens_type, lens_index: 1.56, prescription: rx });
    expect(oneEyeRefusal(packet("progressive_standard"), ["R"])).toMatch(/both/);
    expect(oneEyeRefusal(packet("progressive_standard"), ["R", "L"])).toBeNull();
    expect(oneEyeRefusal({ ...packet("single_vision"), prescription: { ...rx, add_right: null, add_left: null } }, ["L"])).toBeNull();
    expect(oneEyeRefusal({ lens_type: "non_prescription", lens_index: null, prescription: null }, ["R"])).toBeNull();
  });
});
