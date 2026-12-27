import { Migration } from "@medusajs/framework/mikro-orm/migrations";

/**
 * LMS phase 1, the lens scan at Pick (spec PHASE-1-SPEC.md 6.5.2, 8.8, 8.9).
 *
 *   lab_job.reissue_eyes
 *     the eyes the next lens issue replaces ("R", "L"); null is both.
 *   lab_usage.eye
 *     which eye a lens was issued for or returned from. Null for a frame
 *     and for rows from before this change.
 *
 * Written by hand in the shape `medusa db:generate lms` writes for these
 * models, and checked against the module snapshot. Additive.
 */
export class Migration20261226000100 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`alter table if exists "lab_job" add column if not exists "reissue_eyes" text[] null;`);
    this.addSql(`alter table if exists "lab_usage" add column if not exists "eye" text null;`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table if exists "lab_job" drop column if exists "reissue_eyes";`);
    this.addSql(`alter table if exists "lab_usage" drop column if exists "eye";`);
  }
}
