# Mettre la console Headscale derrière le VPN Cloudron

Le réglage **Require VPN** de Cloudron porte sur une app entière. Or vos appareils doivent joindre Headscale sans ce VPN. La solution : installer deux fois la même app.

| App | Rôle | Require VPN |
|---|---|---|
| Headscale principal | sert les appareils, garde toutes les données | non |
| Deuxième Headscale | affiche la console, ne stocke que sa liaison | oui |

Tant que vous ne faites rien, une seule app suffit et rien ne change.

L'app fonctionne à partir de Cloudron 9.1, mais **Require VPN** n'existe qu'à partir de Cloudron 10. Avec une version antérieure, vous pouvez séparer la console, pas la placer derrière le VPN.

## Mise en place

Il n'y a ni commande ni code à saisir.

1. Sauvegardez puis mettez à jour votre Headscale principal.
2. Installez Headscale une seconde fois depuis le même catalogue, sur le même Cloudron, avec sa propre adresse. Dans son contrôle d'accès, n'autorisez que les comptes d'administration. Désactivez son port **DERP STUN Port** à l'installation, ou ensuite dans **Location → Port bindings** : les deux apps demandent par défaut le port UDP 3479, et la console ne s'en sert pas.
3. Dans cette nouvelle app, ouvrez **Settings → Separate console**, choisissez **Manage the separate console**, saisissez l'adresse de votre Headscale principal, puis choisissez **Use this app as its console**. L'app doit être neuve : si elle a déjà des appareils, elle refuse.
4. Le navigateur passe sur le Headscale principal. Vérifiez que l'adresse affichée est celle de la nouvelle app, puis choisissez **Allow**. Si aucun écran d'autorisation n'apparaît, le Headscale principal n'est pas à jour : mettez-le à jour, puis recommencez à l'étape 3.
5. De retour dans la nouvelle app, vérifiez que vos utilisateurs et appareils s'affichent, puis choisissez **Finish**. La console se ferme alors sur l'adresse principale. Avant ce clic, les deux consoles fonctionnent.
6. Dans Cloudron, sous **Network → VPN protection**, choisissez votre app VPN ou les adresses IP autorisées. Ce réglage vaut pour tout le serveur.
7. Connectez votre poste à ce VPN, puis cochez **Access control → Require VPN** dans les réglages de la **nouvelle** app uniquement.

Les appareils restent connectés pendant l'opération. L'autorisation expire au bout de dix minutes et ne sert qu'une fois.

## Au quotidien

- Mettez les deux apps à jour ensemble. La console a besoin que les deux tournent ; les appareils n'ont besoin que de l'app principale.
- Les commandes et guides d'enrôlement affichés par la console indiquent toujours l'adresse principale.
- Un changement de politique d'accès, de relais ou de version d'IP redémarre Headscale et peut prendre quelques minutes. Laissez la page ouverte.
- L'adresse principale refuse la console et l'API native `/api`. Une intégration qui utilise cette API doit passer par le terminal de l'app principale.
- Si vous changez l'adresse de la nouvelle app dans Cloudron, la liaison suit au premier accès.

## Revenir à une seule app

Dans la console, ouvrez **Settings → Separate console** puis **Return to one app**. La console revient sur l'adresse principale, protégée par la connexion Cloudron, sans VPN. Vous pouvez alors désinstaller la deuxième app. Pour la garder comme Headscale vide et indépendant, ouvrez son adresse et choisissez **Disconnect**.

Si le Headscale principal ne répond pas, la deuxième app affiche **The main Headscale is not answering** et propose **Disconnect**. Si l'app principale ne répond pas à ce moment-là, sa console reste fermée. Dans ce cas, ou si la deuxième app est perdue, ouvrez le terminal du Headscale principal dans Cloudron et exécutez :

```sh
rm /app/data/admin-split.json
```

La console se rouvre aussitôt sur l'adresse principale.

## Fonctionnement et limites

- La deuxième app n'accepte que les requêtes du proxy Cloudron, avec un utilisateur connecté. Elle transmet ensuite à l'app principale, par le réseau interne de Cloudron (port `8091`), avec un secret créé pendant la liaison. Les deux sauvegardes Cloudron contiennent ce secret.
- Le relais utilise HTTP sur ce réseau interne. Réservez ce montage à un serveur dont vous maîtrisez les apps.
- L'app ne peut pas vérifier que **Require VPN** est coché. Contrôlez-le depuis un réseau hors VPN et hors des adresses autorisées : Cloudron doit afficher une page « VPN required ».
- Un fichier de liaison illisible ferme la console et laisse les appareils connectés.
- Les deux apps doivent être en HTTPS sur le même Cloudron.

## Installation existante avec « Headscale Console »

L'ancienne app du répertoire `admin` reste compatible : une séparation déjà configurée continue de fonctionner sans intervention. Mais une version ancienne de cette app cesse d'attendre après 30 secondes. Un changement plus long, par exemple de relais ou de version d'IP, affiche alors une erreur alors qu'il continue. Attendez quelques minutes, puis rechargez la page avant de recommencer. Pour passer au nouveau parcours, exécutez la commande `rm` ci-dessus sur l'app principale, suivez la mise en place, puis désinstallez l'ancienne app.
