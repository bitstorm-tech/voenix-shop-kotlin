-- The document format (page width and height of the production PDF) becomes a
-- required part of a mug's details. Without it the PDF fell back to a page that
-- does not fit the mug press. The bottom margin stays optional: absent means none.
--
-- No backfill: a mug with details but without a document format makes this
-- migration fail, and the admin fills the format in before it runs again.
ALTER TABLE article_mugs DROP CONSTRAINT ck_article_mugs_details_all_or_none;

ALTER TABLE article_mugs ADD CONSTRAINT ck_article_mugs_details_all_or_none CHECK (
    (
        height_mm IS NOT NULL
        AND diameter_mm IS NOT NULL
        AND print_template_width_mm IS NOT NULL
        AND print_template_height_mm IS NOT NULL
        AND dishwasher_safe IS NOT NULL
        AND document_format_width_mm IS NOT NULL
        AND document_format_height_mm IS NOT NULL
    )
    OR (
        height_mm IS NULL
        AND diameter_mm IS NULL
        AND print_template_width_mm IS NULL
        AND print_template_height_mm IS NULL
        AND dishwasher_safe IS NULL
        AND filling_quantity IS NULL
        AND document_format_width_mm IS NULL
        AND document_format_height_mm IS NULL
        AND document_format_margin_bottom_mm IS NULL
    )
);
