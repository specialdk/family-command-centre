-- Workspaces (17 Dec 2026): research findings kept on the idea as rich text
-- (Markdown), and the workspace each person last opened in the app, so
-- ChatGPT can tell which one "this" means.
ALTER TABLE "Idea" ADD COLUMN "findings" TEXT;
ALTER TABLE "FamilyMember" ADD COLUMN "lastIdeaId" INTEGER;
ALTER TABLE "FamilyMember" ADD COLUMN "lastIdeaAt" TIMESTAMP(3);
