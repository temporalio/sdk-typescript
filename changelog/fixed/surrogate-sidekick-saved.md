Fixed `encode()` (and the bundled `TextEncoder`) dropping the character that follows a lone high surrogate; it is now encoded as U+FFFD without consuming the next character.
