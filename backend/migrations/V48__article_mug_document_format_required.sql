-- The document format (page width, page height and bottom margin of the
-- production PDF) becomes a required part of a mug's details. Without it the PDF
-- fell back to a page that does not fit the mug press. Since an absent margin no
-- longer stands for "none", a margin of 0 mm becomes a valid value, on the article
-- and on the order snapshot it is copied into.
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
        AND document_format_margin_bottom_mm IS NOT NULL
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

ALTER TABLE article_mugs DROP CONSTRAINT ck_article_mugs_measurements_positive;

ALTER TABLE article_mugs ADD CONSTRAINT ck_article_mugs_measurements_positive CHECK (
    (height_mm IS NULL OR height_mm > 0)
    AND (diameter_mm IS NULL OR diameter_mm > 0)
    AND (print_template_width_mm IS NULL OR print_template_width_mm > 0)
    AND (print_template_height_mm IS NULL OR print_template_height_mm > 0)
    AND (document_format_width_mm IS NULL OR document_format_width_mm > 0)
    AND (document_format_height_mm IS NULL OR document_format_height_mm > 0)
    AND (document_format_margin_bottom_mm IS NULL OR document_format_margin_bottom_mm >= 0)
);

ALTER TABLE order_items DROP CONSTRAINT ck_order_items_measurements_positive;

ALTER TABLE order_items ADD CONSTRAINT ck_order_items_measurements_positive CHECK (
    (print_template_width_mm IS NULL OR print_template_width_mm > 0)
    AND (print_template_height_mm IS NULL OR print_template_height_mm > 0)
    AND (document_format_width_mm IS NULL OR document_format_width_mm > 0)
    AND (document_format_height_mm IS NULL OR document_format_height_mm > 0)
    AND (document_format_margin_bottom_mm IS NULL OR document_format_margin_bottom_mm >= 0)
);
