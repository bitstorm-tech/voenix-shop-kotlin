-- A prompt's `llm` names the fal.ai model that generates its images, out of a fixed list
-- (`IMAGE_MODELS` in the prompt module). Until now it was free text nobody read; every value
-- outside the list becomes the former fixed model. A slot variant's `llm` was never read and goes.
UPDATE prompts
SET llm = 'fal-ai/nano-banana-2/edit'
WHERE llm IS NULL
   OR llm NOT IN ('fal-ai/nano-banana-2/edit', 'openai/gpt-image-2.6/sunburst/edit');

ALTER TABLE prompts
    ALTER COLUMN llm SET NOT NULL,
    ALTER COLUMN llm SET DEFAULT 'fal-ai/nano-banana-2/edit',
    ADD CONSTRAINT ck_prompts_llm CHECK (
        llm IN ('fal-ai/nano-banana-2/edit', 'openai/gpt-image-2.6/sunburst/edit')
    );

ALTER TABLE prompt_slot_variants DROP COLUMN llm;
