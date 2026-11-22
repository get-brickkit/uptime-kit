// Its own module so a bundle evaluates it first: @peculiar/x509 (passkeys) loads tsyringe, which needs this polyfill already present.
import "reflect-metadata";
