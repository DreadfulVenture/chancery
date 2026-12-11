# Code

Context for every agent reading this: this file holds the operator's standing rules for code, always in force.

Never export a name by default. Export a name only when a caller outside the package needs it. Dropping a boundary
without that need makes code worse. In-package tests reach unexported names fine, so "tests might want it" is not a
need. Keep a name unexported until a real caller forces it.

Never type a parameter or field with an inline object literal when the shape names a real thing. Declare a named
interface, exported where the shape's home module is, and type by it; the same shape repeated anywhere types by the
named type too.

Never export a raw constant so a second module can assemble an identity string by hand. Write a factory that owns the
construction, and where a derivation must read the identity back, a predicate beside it, with the literal private to
that one module.
