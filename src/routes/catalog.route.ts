import express from "express";
import validSession from "../middleware/valid-session.middleware";
import requireRole from "../middleware/require-role.middleware";
import CatalogCtrl from "../controllers/catalog.controller";
import ProductCtrl from "../controllers/product.controller";

// Mounted at /units, /categories and /products. Any signed-in user can read
// the catalog (the register needs it); only admins change it. Cost is hidden
// in responses without COST_VIEW — see ProductService.
export const unitRoute = express.Router();
unitRoute.use(validSession);
unitRoute.get("/", CatalogCtrl.listUnits);

export const categoryRoute = express.Router();
categoryRoute.use(validSession);
categoryRoute.get("/", CatalogCtrl.listCategories);
categoryRoute.post("/", requireRole("ADMIN"), CatalogCtrl.createCategory);
categoryRoute.patch("/:id", requireRole("ADMIN"), CatalogCtrl.updateCategory);

export const productRoute = express.Router();
productRoute.use(validSession);
productRoute.get("/", ProductCtrl.list);
// Before /:id, so "pinned" isn't read as a product id.
productRoute.get("/pinned", ProductCtrl.listPinned);
productRoute.put("/pinned", requireRole("ADMIN"), ProductCtrl.setPinned);
productRoute.get("/:id", ProductCtrl.get);
productRoute.post("/", requireRole("ADMIN"), ProductCtrl.create);
productRoute.put("/:id", requireRole("ADMIN"), ProductCtrl.update);
productRoute.post("/:id/archive", requireRole("ADMIN"), ProductCtrl.archive);
productRoute.post("/:id/restore", requireRole("ADMIN"), ProductCtrl.restore);
