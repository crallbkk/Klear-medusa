import { Migration } from "@medusajs/framework/mikro-orm/migrations";

/**
 * LMS phase 1, readiness holds (spec PHASE-1-SPEC.md 2.3.5, 2.5).
 *
 *   lab_job.hold_kind
 *     which system hold a held job is under (`lens_not_stocked`,
 *     `frame_not_traced`), or null for a person's hold. Written by the
 *     production writer only, with `on_hold`.
 *   lab_job.frame_product_id
 *     the Medusa product of the order's frame line, so the edger trace
 *     slot can be read from the product. Not prescription data.
 *
 * Written by hand in the shape `medusa db:generate lms` writes for these
 * models, and checked against the module snapshot.
 *
 * Additive: two nullable columns, no backfill. A module migration cannot
 * use Query, so older jobs get `frame_product_id` from `lab-readiness`.
 */
export class Migration20261209000100 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`alter table if exists "lab_job" add column if not exists "hold_kind" text null, add column if not exists "frame_product_id" text null;`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table if exists "lab_job" drop column if exists "hold_kind", drop column if exists "frame_product_id";`);
  }
}
