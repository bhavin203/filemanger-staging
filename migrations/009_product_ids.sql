-- Preserve short plan names and allow full store identifiers with numeric suffixes.
ALTER TABLE users
  DROP CONSTRAINT users_product_check,
  ADD CONSTRAINT users_product_check CHECK (
    char_length(product) BETWEEN 1 AND 255
    AND product ~ '^[A-Za-z0-9._-]+$'
    AND product ~* '(^|[^a-z])(weekly|monthly|yearly)([^a-z]|$)'
  );
