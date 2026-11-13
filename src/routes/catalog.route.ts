import express from "express";
import validSession from "../middleware/valid-session.middleware";
import requireRole from "../middleware/require-role.middleware";
import CatalogCtrl from "../controllers/catalog.controller";
import ProductCtrl from "../controllers/product.controller";
import ModifierCtrl from "../controllers/modifier.controller";

// Mounted at /units, /categories, /products and /modifier-groups. Any signed-in user can read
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

// Mounted at /modifier-groups: the choices the register offers on products.
export const modifierGroupRoute = express.Router();
modifierGroupRoute.use(validSession);
modifierGroupRoute.get("/", ModifierCtrl.list);
modifierGroupRoute.get("/:id", ModifierCtrl.get);
modifierGroupRoute.post("/", requireRole("ADMIN"), ModifierCtrl.create);
modifierGroupRoute.put("/:id", requireRole("ADMIN"), ModifierCtrl.update);
modifierGroupRoute.post("/:id/archive", requireRole("ADMIN"), ModifierCtrl.archive);
modifierGroupRoute.post("/:id/restore", requireRole("ADMIN"), ModifierCtrl.restore);
