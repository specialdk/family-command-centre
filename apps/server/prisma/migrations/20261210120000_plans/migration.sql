-- Plans: an event can hold its own task list.
ALTER TABLE "Task" ADD COLUMN "eventId" INTEGER;
CREATE INDEX "Task_eventId_idx" ON "Task"("eventId");
ALTER TABLE "Task" ADD CONSTRAINT "Task_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE SET NULL ON UPDATE CASCADE;
