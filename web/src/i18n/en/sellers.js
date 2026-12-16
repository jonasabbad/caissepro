export default {
  "sellers": {
    "subtitle": "Each seller has their own login and you choose what they can do. Every sale is recorded under the seller who is signed in.",
    "add": "Add a seller",
    "edit": "Edit seller",
    "view": "View seller",
    "delete": "Delete seller",
    "actions": "Actions",
    "you": "you",
    "search": "Name, email or phone…",
    "noMatch": "No seller matches",
    "emptyHint": "Add your sellers: each one gets their own login.",
    "filters": {
      "allStatuses": "All statuses",
      "allRoles": "All roles"
    },
    "counts": {
      "total": "Sellers",
      "active": "Active",
      "withAccount": "With an account",
      "seats": "Accounts used"
    },
    "lastLogin": "Last login",
    "never": "never",
    "commission": "Commission {n}%",
    "email": "Login email",
    "password": "Password",
    "showPassword": "Show password",
    "generate": "Generate a password",
    "role": "Role",
    "roles": {
      "admin": "Owner",
      "manager": "Manager",
      "cashier": "Seller"
    },
    "roleHint": "Changing the role signs the seller out: they sign in again with their new access.",
    "withAccount": "Create their login",
    "withAccountHint": "The seller signs in with their own email and password. They start with the “seller” access, which you adjust on their page.",
    "withoutAccountHint": "Without an account, the seller is only picked at the till by a manager. You can create one later.",
    "changeEmail": "Change email",
    "resetPassword": "New password",
    "createAccount": "Create their account",
    "deactivateConfirm": "Deactivate {name}? They will no longer be able to sign in or be selected at the till. Their history is kept.",
    "activateConfirm": "Reactivate {name}? They will be able to sign in and sell again.",
    "deleteConfirm": "Delete {name}? If they already made sales or other operations, they are only deactivated to keep the history; otherwise their account is deleted for good.",
    "errors": {
      "firstName": "First name is required",
      "phone": "Invalid phone number",
      "commission": "Commission must be between 0 and 100%",
      "email": "Invalid email",
      "password": "The password must be at least 10 characters"
    },
    "toast": {
      "created": "Seller added",
      "updated": "Seller updated",
      "activated": "Seller reactivated",
      "deactivated": "Seller deactivated",
      "deleted": "Seller deleted",
      "keptDeactivated": "Seller deactivated: they have {n} operation(s) in the history, which are kept",
      "email": "Email changed",
      "password": "Password changed: their open sessions are closed",
      "account": "Account created",
      "permissions": "Permissions saved",
      "permissionsReset": "Permissions reset to the role's"
    },
    "dialogs": {
      "email": {
        "title": "Change email",
        "text": "The seller will now sign in with this new email."
      },
      "password": {
        "title": "New password",
        "text": "Give it to the seller. Their open sessions are closed."
      },
      "account": {
        "title": "Create their account",
        "text": "The seller will sign in with their own email and password."
      }
    },
    "activity": {
      "title": "Activity",
      "sales": "Sales completed",
      "salesTotal": "Sales amount",
      "refunds": "Refunds",
      "transactions": "Operations recorded",
      "cancelled": "Cancelled sales",
      "date": "Date and time",
      "number": "No.",
      "type": "Type",
      "amount": "Amount",
      "none": "No activity in this period",
      "creditedBy": "(recorded by a manager)",
      "types": {
        "sale": "Sale",
        "credit": "Credit sale",
        "exchange": "Trade-in",
        "return": "Return",
        "reservation": "Reservation",
        "trade_in": "Trade-in"
      }
    },
    "permissions": {
      "title": "Permissions",
      "module": "Section",
      "owner": "The owner has full access.",
      "self": "You cannot change your own permissions.",
      "readOnly": "Only the owner changes permissions.",
      "custom": "Permissions chosen for this seller.",
      "roleDefaults": "Everything their role allows (not customized).",
      "preset": "“Seller” access",
      "reset": "Role access",
      "notForRole": "Not allowed for this role",
      "hint": "Greyed-out boxes are not available for this role (a seller never sees expenses or profit & loss). Changes apply from the seller’s next action.",
      "actions": {
        "view": "View",
        "create": "Create",
        "edit": "Edit",
        "delete": "Delete"
      },
      "modules": {
        "dashboard": "Dashboard",
        "pos": "Till (point of sale)",
        "products": "Products",
        "inventory": "Stock",
        "phones": "Phones & IMEI",
        "sales": "Sales",
        "customers": "Customers",
        "repairs": "Repairs",
        "supplierOrders": "Supplier orders",
        "expenses": "Expenses",
        "finance": "Finance (profit & loss)",
        "reports": "Reports",
        "refunds": "Refunds",
        "settings": "Settings",
        "bank": "Bank details (RIB)",
        "sellers": "Sellers"
      }
    }
  }
};
