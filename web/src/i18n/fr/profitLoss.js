export default {
  "profitLoss": {
    "title": "Compte de résultat",
    "subtitle": "Ce que l’entreprise a réellement gagné ou perdu sur la période",
    "periods": {
      "today": "Aujourd’hui",
      "thisWeek": "Cette semaine",
      "thisMonth": "Ce mois",
      "lastMonth": "Mois dernier",
      "thisYear": "Cette année",
      "custom": "Personnalisé"
    },
    "from": "Du",
    "to": "Au",
    "result": {
      "profit": "Bénéfice net",
      "loss": "Perte nette",
      "ofRevenue": "{pct} % du chiffre d’affaires",
      "noActivity": "Aucune activité enregistrée sur cette période"
    },
    "cards": {
      "revenue": "Chiffre d’affaires",
      "revenueHint": "Net de {refunds} de remboursements",
      "cogs": "Coût des marchandises vendues",
      "cogsHint": "Coût de ce qui a été vendu (y c. coûts de réparation)",
      "grossProfit": "Marge brute",
      "grossHint": "{pct} % de marge brute",
      "expenses": "Charges d’exploitation",
      "expensesHint": "{n} dépense(s)",
      "netProfit": "Bénéfice / perte net",
      "netHint": "{pct} % de marge nette",
      "purchases": "Achats fournisseurs",
      "purchasesHint": "Ajoutés au stock, non déduits"
    },
    "breakdown": {
      "title": "Détail",
      "income": "Produits",
      "costs": "Coût des ventes",
      "expenses": "Charges d’exploitation",
      "total": "Total",
      "share": "Part",
      "none": "Rien sur cette période"
    },
    "income": {
      "products": "Ventes de produits",
      "devices": "Ventes de téléphones et appareils",
      "repairs": "Réparations",
      "other": "Autres revenus",
      "adjustment": "Remises, taxes et ajustements"
    },
    "costs": {
      "products": "Produits vendus (coût d’achat)",
      "devices": "Téléphones et appareils vendus (coût d’achat)",
      "repairParts": "Pièces de réparation",
      "repairLabor": "Techniciens et autres coûts de réparation",
      "adjustment": "Taxes et ajustements"
    },
    "purchases": {
      "title": "Achats fournisseurs (stock)",
      "text": "Achats de la période : {total} en {n} achat(s). Ils entrent en stock et ne deviennent un coût qu’à la vente des marchandises : ils ne sont donc pas déduits ici. Les paiements fournisseurs ne sont pas des charges non plus.",
      "devices": "Téléphones et appareils",
      "products": "Autres produits",
      "adjustment": "Remises, taxes et frais",
      "returns": "Retours fournisseurs"
    },
    "charts": {
      "revenueVsExpenses": "Chiffre d’affaires vs coûts et charges",
      "profits": "Marge brute vs bénéfice net",
      "monthly": "Mois par mois",
      "expensesByCategory": "Charges par catégorie",
      "revenue": "Chiffre d’affaires",
      "costOfSales": "Coût des ventes",
      "expenses": "Charges",
      "grossProfit": "Marge brute",
      "netProfit": "Bénéfice net",
      "noExpenses": "Aucune charge sur cette période"
    },
    "entries": {
      "title": "Détail des opérations",
      "search": "Chercher une référence, une description ou une catégorie…",
      "allTypes": "Tous les types",
      "date": "Date",
      "type": "Type",
      "description": "Description",
      "category": "Catégorie",
      "income": "Recette",
      "expense": "Dépense",
      "impact": "Effet sur le résultat",
      "totals": "Total ({n})",
      "stock": "Stock {amount}",
      "stockOut": "Sortie de stock {amount}",
      "none": "Aucune opération",
      "pageOf": "Page {page} sur {total}"
    },
    "types": {
      "sale": "Vente",
      "return": "Retour / remboursement",
      "repair": "Réparation",
      "expense": "Dépense",
      "purchase": "Achat (stock)",
      "supplier_return": "Retour fournisseur (stock)"
    },
    "cats": {
      "products": "Produits",
      "devices": "Téléphones et appareils",
      "mixed": "Produits + appareils",
      "repairs": "Réparations",
      "order": "Commande fournisseur",
      "invoice": "Facture fournisseur",
      "supplier_return": "Retour fournisseur"
    },
    "method": {
      "title": "Méthode de calcul",
      "lines": [
        "Chiffre d’affaires = ventes validées − remboursements + réparations terminées et entièrement payées. Les ventes annulées et les réparations non payées sont exclues.",
        "Coût des marchandises vendues = coût d’achat des articles réellement vendus (net des retours) + coûts directs des réparations. Le stock invendu reste en stock.",
        "Marge brute = chiffre d’affaires − coût des marchandises vendues. Bénéfice net = marge brute − charges d’exploitation (page Dépenses, comptées une fois).",
        "Les achats et paiements fournisseurs, et l’argent entré ou sorti de la caisse, ne sont ni des recettes ni des charges."
      ]
    },
    "error": "Le compte de résultat n’a pas pu être chargé"
  }
};
