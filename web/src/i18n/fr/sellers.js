export default {
  "sellers": {
    "subtitle": "Chaque vendeur a son propre compte (email et mot de passe) et vous choisissez ce qu’il peut faire. Les ventes sont attribuées au vendeur connecté.",
    "add": "Ajouter un vendeur",
    "edit": "Modifier le vendeur",
    "view": "Voir le vendeur",
    "delete": "Supprimer le vendeur",
    "actions": "Actions",
    "you": "vous",
    "search": "Nom, email ou téléphone…",
    "noMatch": "Aucun vendeur ne correspond",
    "emptyHint": "Ajoutez vos vendeurs : chacun aura son propre compte de connexion.",
    "filters": {
      "allStatuses": "Tous les statuts",
      "allRoles": "Tous les rôles"
    },
    "counts": {
      "total": "Vendeurs",
      "active": "Actifs",
      "withAccount": "Avec un compte",
      "seats": "Comptes utilisés"
    },
    "lastLogin": "Dernière connexion",
    "never": "jamais",
    "commission": "Commission {n} %",
    "email": "Email de connexion",
    "password": "Mot de passe",
    "showPassword": "Afficher le mot de passe",
    "generate": "Générer un mot de passe",
    "role": "Rôle",
    "roles": {
      "admin": "Propriétaire",
      "manager": "Responsable",
      "cashier": "Vendeur"
    },
    "roleHint": "Changer le rôle déconnecte le vendeur : il se reconnecte avec ses nouveaux accès.",
    "withAccount": "Créer son compte de connexion",
    "withAccountHint": "Le vendeur se connecte avec son propre email et mot de passe. Il commence avec les accès « vendeur » : vous les ajustez ensuite sur sa fiche.",
    "withoutAccountHint": "Sans compte, le vendeur est seulement choisi à la caisse par un responsable. Vous pourrez lui créer un compte plus tard.",
    "changeEmail": "Changer l’email",
    "resetPassword": "Nouveau mot de passe",
    "createAccount": "Créer son compte",
    "deactivateConfirm": "Désactiver {name} ? Il ne pourra plus se connecter ni être choisi à la caisse. Son historique est conservé.",
    "activateConfirm": "Réactiver {name} ? Il pourra de nouveau se connecter et vendre.",
    "deleteConfirm": "Supprimer {name} ? S’il a déjà réalisé des ventes ou des opérations, il est seulement désactivé pour garder l’historique ; sinon son compte est supprimé définitivement.",
    "errors": {
      "firstName": "Le prénom est obligatoire",
      "phone": "Numéro de téléphone invalide",
      "commission": "La commission doit être entre 0 et 100 %",
      "email": "Email invalide",
      "password": "Le mot de passe doit contenir au moins 10 caractères"
    },
    "toast": {
      "created": "Vendeur ajouté",
      "updated": "Vendeur modifié",
      "activated": "Vendeur réactivé",
      "deactivated": "Vendeur désactivé",
      "deleted": "Vendeur supprimé",
      "keptDeactivated": "Vendeur désactivé : il a {n} opération(s) dans l’historique, qui sont conservées",
      "email": "Email modifié",
      "password": "Mot de passe modifié : ses sessions ouvertes sont fermées",
      "account": "Compte créé",
      "permissions": "Autorisations enregistrées",
      "permissionsReset": "Autorisations remises à celles du rôle"
    },
    "dialogs": {
      "email": {
        "title": "Changer l’email",
        "text": "Le vendeur se connectera désormais avec ce nouvel email."
      },
      "password": {
        "title": "Nouveau mot de passe",
        "text": "Communiquez-le au vendeur. Ses sessions ouvertes sont fermées."
      },
      "account": {
        "title": "Créer son compte",
        "text": "Le vendeur se connectera avec son propre email et mot de passe."
      }
    },
    "activity": {
      "title": "Activité",
      "sales": "Ventes réalisées",
      "salesTotal": "Montant des ventes",
      "refunds": "Remboursements",
      "transactions": "Opérations enregistrées",
      "cancelled": "Ventes annulées",
      "date": "Date et heure",
      "number": "N°",
      "type": "Type",
      "amount": "Montant",
      "none": "Aucune activité sur cette période",
      "creditedBy": "(attribuée par un responsable)",
      "types": {
        "sale": "Vente",
        "credit": "Vente à crédit",
        "exchange": "Échange",
        "return": "Remboursement",
        "reservation": "Réservation",
        "trade_in": "Reprise"
      }
    },
    "permissions": {
      "title": "Autorisations",
      "module": "Module",
      "owner": "Le propriétaire a tous les accès.",
      "self": "Vous ne pouvez pas modifier vos propres autorisations.",
      "readOnly": "Seul le propriétaire modifie les autorisations.",
      "custom": "Autorisations choisies pour ce vendeur.",
      "roleDefaults": "Tous les accès permis par son rôle (non personnalisés).",
      "preset": "Accès « vendeur »",
      "reset": "Accès du rôle",
      "notForRole": "Non autorisé pour ce rôle",
      "hint": "Les cases grisées ne sont pas permises par le rôle (un vendeur n’a jamais accès aux dépenses ni au compte de résultat). Les changements s’appliquent dès la prochaine action du vendeur.",
      "actions": {
        "view": "Voir",
        "create": "Créer",
        "edit": "Modifier",
        "delete": "Supprimer"
      },
      "modules": {
        "dashboard": "Tableau de bord",
        "pos": "Caisse (point de vente)",
        "products": "Produits",
        "inventory": "Stock",
        "phones": "Téléphones et IMEI",
        "sales": "Ventes",
        "customers": "Clients",
        "repairs": "Réparations",
        "supplierOrders": "Commandes fournisseurs",
        "expenses": "Dépenses",
        "finance": "Finance (compte de résultat)",
        "reports": "Rapports",
        "refunds": "Remboursements",
        "settings": "Paramètres",
        "bank": "Coordonnées bancaires (RIB)",
        "sellers": "Vendeurs"
      }
    }
  }
};
