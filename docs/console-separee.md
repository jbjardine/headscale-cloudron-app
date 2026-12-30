# Mettre la console Headscale derrière le VPN Cloudron

Le réglage **Require VPN** de Cloudron porte sur une app entière. Or vos appareils doivent joindre Headscale sans ce VPN. La solution : installer deux fois la même app.

| App | Rôle | Require VPN |
|---|---|---|
| Headscale principal | sert les appareils, garde toutes les données | non |
| Deuxième Headscale | affiche la console, ne stocke que sa liaison | oui |

Tant que vous ne faites rien, une seule app suffit et rien ne change.

## Mise en place

Il n'y a ni commande ni code à saisir.

1. Sauvegardez puis mettez à jour votre Headscale principal.
2. Installez Headscale une seconde fois depuis le même catalogue, sur le même Cloudron, avec sa propre adresse. Dans son contrôle d'accès, n'autorisez que les comptes d'administration.
3. Dans cette nouvelle app, ouvrez **Settings → Separate console** et saisissez l'adresse de votre Headscale principal.
4. Le navigateur passe sur le Headscale principal. Vérifiez que l'adresse affichée est celle de la nouvelle app, puis choisissez **Allow**.
5. De retour dans la nouvelle app, vérifiez que vos utilisateurs et appareils s'affichent, puis choisissez **Finish**. La console se ferme alors sur l'adresse principale. Avant ce clic, les deux consoles fonctionnent.
6. Connectez votre poste au VPN Cloudron, puis cochez **Require VPN** dans les réglages de la **nouvelle** app uniquement.

Les appareils restent connectés pendant l'opération. L'autorisation expire au bout de dix minutes et ne sert qu'une fois.

## Au quotidien

- Mettez les deux apps à jour ensemble. Elles doivent tourner toutes les deux.
- Les commandes et guides d'enrôlement affichés par la console indiquent toujours l'adresse principale.
- L'adresse principale refuse la console et l'API native `/api`. Une intégration qui utilise cette API doit passer par le terminal de l'app principale.
- Si vous changez l'adresse de la nouvelle app dans Cloudron, la liaison suit au premier accès.

## Revenir à une seule app

Dans la console, ouvrez **Settings → Separate console** puis **Return to one app**. La console revient sur l'adresse principale, protégée par la connexion Cloudron, sans VPN. La deuxième app redevient un Headscale vide que vous pouvez désinstaller.

Si le Headscale principal ne répond pas, la deuxième app propose **Disconnect**. Si elle est elle-même perdue, ouvrez le terminal du Headscale principal dans Cloudron et exécutez :

```sh
rm /app/data/admin-split.json
```

La console se rouvre aussitôt sur l'adresse principale.

## Fonctionnement et limites

- La deuxième app n'accepte que les requêtes du proxy Cloudron, avec un utilisateur connecté. Elle transmet ensuite à l'app principale, par le réseau interne de Cloudron (port `8091`), avec un secret créé pendant la liaison. Les deux sauvegardes Cloudron contiennent ce secret.
- Le relais utilise HTTP sur ce réseau interne. Réservez ce montage à un serveur dont vous maîtrisez les apps.
- L'app ne peut pas vérifier que **Require VPN** est coché. Contrôlez-le depuis un réseau hors VPN.
- Un fichier de liaison illisible ferme la console et laisse les appareils connectés.
- Les deux apps doivent être en HTTPS sur le même Cloudron.

## Installation existante avec « Headscale Console »

L'ancienne app du répertoire `admin` reste compatible : une séparation déjà configurée continue de fonctionner sans intervention. Pour passer au nouveau parcours, exécutez la commande `rm` ci-dessus sur l'app principale, suivez la mise en place, puis désinstallez l'ancienne app.
