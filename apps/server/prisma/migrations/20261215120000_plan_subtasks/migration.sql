-- Plans get a third level (sub-tasks), and an idea can be an undated plan.
ALTER TABLE "Task" ADD COLUMN "parentId" INTEGER;
CREATE INDEX "Task_parentId_idx" ON "Task"("parentId");
ALTER TABLE "Task" ADD CONSTRAINT "Task_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Idea" ADD COLUMN "isPlan" BOOLEAN NOT NULL DEFAULT false;
