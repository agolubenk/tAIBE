# -*- coding: utf-8 -*-
"""Гейт тестов Нерва: без eval/tools (выгрузка только eval/nerve) модуль пропускается, а не краснеет."""
import os
import unittest

TOOLS = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), os.pardir, "tools"))

if not os.path.isdir(TOOLS):
    raise unittest.SkipTest("нет eval/tools — выгрузка только eval/nerve")
