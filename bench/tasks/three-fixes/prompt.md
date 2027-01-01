Three separate bugs to fix; they have nothing to do with each other:

1. Reserving stock for an order that can't be filled still takes some of it. If the first line is in stock and the second isn't, the error is right but the first line's units are gone. A reservation that fails must leave every stock level as it was. Mind that the same product can be on two lines of one order.
2. The TAKE5 discount on an order under 5.00 gives a negative total. A discount must never take an order below zero.
3. Orders are listed as A-1, A-10, A-2. Order ids should sort by their number, so A-2 comes before A-10. Different letters still sort alphabetically first (A-10 before B-1).
