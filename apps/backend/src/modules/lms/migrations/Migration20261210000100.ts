import { Migration } from "@medusajs/framework/mikro-orm/migrations";

/**
 * LMS phase 1, job cards (spec PHASE-1-SPEC.md 3, 4, 8.2).
 *
 *   lab_print
 *     one card queued for the print agent. No card content, no SKU: the
 *     card is built from the packet when fetched. At most one live
 *     (`waiting` or `fetched`) card per job and kind.
 *   lab_print_agent
 *     when the print agent last polled (one row), for "printer offline".
 *
 * Written by hand in the shape `medusa db:generate lms` writes for this
 * model, and checked against the module snapshot. Additive.
 */
export class Migration20261210000100 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`create table if not exists "lab_print" ("id" text not null, "lab_job_id" text not null, "kind" text not null, "reprint_reason" text null, "status" text not null default 'waiting', "packet_hash" text not null, "attempts" integer not null default 0, "sends" integer not null default 0, "failures" integer not null default 0, "fetched_at" timestamptz null, "done_at" timestamptz null, "voided_at" timestamptz null, "failure_code" text null, "on_paper" boolean not null default false, "requested_by" text null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "lab_print_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_lab_print_deleted_at" ON "lab_print" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_lab_print_lab_job_id" ON "lab_print" ("lab_job_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "UQ_lab_print_live_job_kind" ON "lab_print" ("lab_job_id", "kind") WHERE status IN ('waiting', 'fetched') AND deleted_at IS NULL;`);
    this.addSql(`create table if not exists "lab_print_agent" ("id" text not null, "last_poll_at" timestamptz not null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "lab_print_agent_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_lab_print_agent_deleted_at" ON "lab_print_agent" ("deleted_at") WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "lab_print" cascade;`);
    this.addSql(`drop table if exists "lab_print_agent" cascade;`);
  }
}
