-- Allow the plan keyword anywhere in a product ID, including inside a longer name.
ALTER TABLE public.users
  DROP CONSTRAINT users_product_check,
  ADD CONSTRAINT users_product_check CHECK (
    char_length(product) BETWEEN 1 AND 255
    AND product ~ '^[A-Za-z0-9._-]+$'
    AND product ~* '(weekly|monthly|yearly)'
  );
