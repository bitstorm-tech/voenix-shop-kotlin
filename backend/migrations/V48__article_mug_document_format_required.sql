-- The document format of a mug (page width, page height and bottom margin of the
-- production PDF) becomes a required part of its details: without it the PDF fell
-- back to a page that does not fit the mug press.
--
-- An absent margin used to mean "no margin". Now that the margin is required, 0 mm
-- is a valid value, on the article and on the order snapshot it is copied into.
--
-- No backfill: every mug with details already carries a full document format.
ALTER TABLE article_mugs
    DROP CONSTRAINT ck_article_mugs_details_all_or_none,
    ADD CONSTRAINT ck_article_mugs_details_all_or_none CHECK (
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
    ),
    DROP CONSTRAINT ck_article_mugs_measurements_positive,
    ADD CONSTRAINT ck_article_mugs_measurements_positive CHECK (
        (height_mm IS NULL OR height_mm > 0)
        AND (diameter_mm IS NULL OR diameter_mm > 0)
        AND (print_template_width_mm IS NULL OR print_template_width_mm > 0)
        AND (print_template_height_mm IS NULL OR print_template_height_mm > 0)
        AND (document_format_width_mm IS NULL OR document_format_width_mm > 0)
        AND (document_format_height_mm IS NULL OR document_format_height_mm > 0)
        AND (document_format_margin_bottom_mm IS NULL OR document_format_margin_bottom_mm >= 0)
    );

ALTER TABLE order_items
    DROP CONSTRAINT ck_order_items_measurements_positive,
    ADD CONSTRAINT ck_order_items_measurements_positive CHECK (
        (print_template_width_mm IS NULL OR print_template_width_mm > 0)
        AND (print_template_height_mm IS NULL OR print_template_height_mm > 0)
        AND (document_format_width_mm IS NULL OR document_format_width_mm > 0)
        AND (document_format_height_mm IS NULL OR document_format_height_mm > 0)
        AND (document_format_margin_bottom_mm IS NULL OR document_format_margin_bottom_mm >= 0)
    );
