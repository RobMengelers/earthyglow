-- Custom tester items have no recipe. Each line can now list the materials
-- one item used ([{ materialId, amount }]), so they are deducted from stock.
ALTER TABLE "TesterOrderItem" ADD COLUMN "materials" JSONB NOT NULL DEFAULT '[]';
