"""The tables, one module for each group of them. Importing this package alone loads none."""

import importlib
import pkgutil


def register_all_models() -> None:
    """Import every model module, so `Base.metadata` knows every table.

    A program that imports only the models it uses cannot save a row whose foreign key names a
    table of another module.
    """
    for module in pkgutil.iter_modules(__path__):
        importlib.import_module(f"{__name__}.{module.name}")
