// The lab module's database tests: one runner, one Medusa module instance
// per test, every suite inside it.
//
// One file on purpose. Medusa's module loader keeps process-wide state that
// does not survive being loaded into a second Jest module registry, so two
// spec files that each start a runner fail in the same process ("Loaders for
// module Custom: lms failed"). Add a new suite as a `*.db-suite.ts` file
// exporting a function, and call it here.

import { moduleIntegrationTestRunner } from "@medusajs/test-utils";
import type LmsModuleService from "../service";
import { LMS_MODULE } from "../service";
import { TEST_DB_NAME, resetDatabase } from "./db-harness";
import { productionSuite } from "./production.db-suite";
import { releaseSuite } from "./release.db-suite";
import { orderEventsSuite } from "./order-events.db-suite";
import { screensSuite } from "./screens.db-suite";
import { failedSaveSuite } from "./failed-save.db-suite";
import { lensStockSuite } from "./lens-stock.db-suite";
import { writeOffSuite } from "./write-off.db-suite";
import { projectionSuite } from "./projection.db-suite";
import { printSuite } from "./print.db-suite";
import { stationsSuite } from "./stations.db-suite";

jest.setTimeout(120_000);

moduleIntegrationTestRunner<LmsModuleService>({
  moduleName: LMS_MODULE,
  resolve: "./src/modules/lms",
  dbName: TEST_DB_NAME,
  // No models handed to the runner: it would build the schema from them.
  // The schema here comes from the migration files instead.
  moduleModels: [],
  hooks: {
    beforeModuleInit: async () => {
      await resetDatabase();
    },
  },
  testSuite: ({ service }) => {
    productionSuite(service);
    releaseSuite(service);
    orderEventsSuite(service);
    screensSuite(service);
    failedSaveSuite(service);
    lensStockSuite(service);
    writeOffSuite(service);
    projectionSuite(service);
    printSuite(service);
    stationsSuite(service);
  },
});
