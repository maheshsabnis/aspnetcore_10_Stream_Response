using Microsoft.AspNetCore.Mvc;

namespace net10streamai.Controllers;

public class HomeController : Controller
{
    public IActionResult Index() => View();
}
