ALTER TABLE `documents` ADD `processingStage` varchar(32) NOT NULL DEFAULT 'queued';
--> statement-breakpoint
UPDATE `documents` SET `processingStage` = CASE WHEN `processingStatus` = 'ready' THEN 'completed' WHEN `processingStatus` = 'failed' THEN 'failed' WHEN `processingStatus` = 'processing' THEN 'extracting' ELSE 'queued' END;
